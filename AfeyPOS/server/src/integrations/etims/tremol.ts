/**
 * Tremol fiscal units through Tremol ZFP Lab Server's Direct API.
 *
 * The Kenya G03 profile follows the supplied TSL workflow and KE CU protocol:
 * OpenReceipt/OpenInvoiceWithFreeCustomerData, SellPLUfromExtDB_HS, a read of the
 * configured G03 VAT groups, receipt-total checks, then CloseReceipt. Generic non-Kenya Tremol ETR behavior stays separate.
 */
import { IntegrationError } from '../http.js';
import { classifyTransportError, FiscalDisconnectedError, FiscalUncertainError, FiscalUnsupportedError } from '../fiscal/adapter.js';
import { readEtrSignature, type EtrConfig, type EtrInvoice, type EtrSignature } from './etr.js';
import type { EtimsGateway, EtimsItem, EtimsSale } from './client.js';
import type { TimsSignature } from '../tims/adapter.js';

type TaxCode = 'A' | 'B' | 'C' | 'D' | 'E';
type VatClass = '1' | '2' | '3' | '4' | '5';
type G03VatClass = 'A' | 'B' | 'C' | 'D' | 'E';
type G03HsCode = { number: number; code: string; name: string; exempt: boolean; unit: string; vatRate: number };

// Adapter instances are created per request, so keep only this read-only device
// configuration briefly across instances. The pre-close VAT readback remains the
// final safety check if someone reprograms the CU while a sale is in progress.
const G03_HS_CACHE_MS = 30_000;
const g03HsCache = new Map<string, { at: number; value: { codes: G03HsCode[]; vatRates: Record<G03VatClass, number> } }>();

export interface TremolConfig {
  url?: string;
  operatorNum?: string;
  operatorPass?: string;
  requireOperatorPassword?: boolean;
  /** Configure the G03's USB/serial or TCP link through ZFPLabServer settings(). */
  linkMode?: 'serial' | 'tcp';
  comPort?: string;
  baudRate?: number;
  deviceIp?: string;
  devicePort?: number;
  devicePassword?: string;
  /** Ask ZFPLabServer to retain the connection to the control unit between commands. */
  keepPortOpen?: boolean;
  cuSerial?: string;
  timeoutSeconds?: number;
  /** Optional customer fields on Kenya G03 invoice/credit-note operations. */
  buyerAddress?: string;
  buyerCity?: string;
  /** Generic Tremol adapter's legacy VAT group mapping; the Kenya G03 profile sends VAT letters directly. */
  vatClassByTaxCode?: Partial<Record<TaxCode, VatClass>>;
  fieldInvoice?: string;
  fieldSerial?: string;
  fieldQr?: string;
  fieldDate?: string;
  deviceType?: 'G03_TYPE_B' | 'G03_TYPE_C';
  /** The server callback is used to durably record recovery before a new invoice is opened. */
  onRecovery?: (event: { step: string; response?: unknown }) => Promise<void>;
}

export interface TremolAnswer {
  code: number;
  attrs: Record<string, string>;
  raw: string;
}

export type TremolG03ErrorCode =
  | 'ERR_OPEN_RECEIPT'
  | 'ERR_Z_REPORT_REQUIRED'
  | 'ERR_INVALID_BUYER_PIN'
  | 'ERR_ORIGINAL_INV_NOT_FOUND'
  | 'ERR_PAPER_OUT'
  | 'ERR_FISCAL_MEMORY_FULL'
  | 'ERR_OFFLINE_BUFFER_FULL'
  | 'ERR_DEVICE_ERROR';

export interface TremolG03ErrorInfo {
  code: TremolG03ErrorCode;
  domainCode: 'RECOVERABLE_OPEN_RECEIPT' | 'BLOCKED_Z_REPORT_REQUIRED' | 'REJECTED_INVALID_PIN' | 'REJECTED_INVALID_ORIGINAL_INVOICE' | 'DEVICE_PAPER_OUT' | 'DEVICE_MEMORY_FULL' | 'DEVICE_ERROR';
  rawCode: string;
  userMessage: string;
  retryable: boolean;
}

/** Convert the Kenya G03 symbolic or byte error into the POS domain message and retry policy. */
function statusByte(value: unknown): number {
  const text = String(value ?? '').trim();
  if (/^0x[\da-f]+$/i.test(text)) return Number.parseInt(text.slice(2), 16);
  // ZFP SDK exception XML encodes STE1/STE2 bytes as two hexadecimal digits.
  if (/^[\da-f]{2}$/i.test(text)) return Number.parseInt(text, 16);
  return Number(text);
}

export function mapTremolG03Error(rawCode: unknown, detail = '', status?: { ste1?: unknown; ste2?: unknown }): TremolG03ErrorInfo {
  const raw = String(rawCode ?? '').trim();
  const token = `${raw} ${detail}`.toUpperCase();
  const ste1 = statusByte(status?.ste1);
  const ste2 = statusByte(status?.ste2);

  if (/ERR_OPEN_RECEIPT|OPEN_RECEIPT/.test(token) || ste1 === 0x34 || ste1 === 0x3d) return {
    code: 'ERR_OPEN_RECEIPT', domainCode: 'RECOVERABLE_OPEN_RECEIPT', rawCode: raw, userMessage: 'The Tremol G03 reports an unfinished receipt. Afey POS will not cancel or resend it automatically; inspect the electronic journal and reconcile first.', retryable: false,
  };
  if (/ERR_Z_REPORT_REQUIRED|Z_REPORT_REQUIRED/.test(token) || ste1 === 0x3b || ste2 === 0x33) return {
    code: 'ERR_Z_REPORT_REQUIRED', domainCode: 'BLOCKED_Z_REPORT_REQUIRED', rawCode: raw, userMessage: 'A manager must run the daily Z report on the Tremol G03 before more invoices can be signed.', retryable: false,
  };
  if (/ERR_INVALID_BUYER_PIN|INVALID_BUYER_PIN/.test(token) || ste2 === 0x3b) return {
    code: 'ERR_INVALID_BUYER_PIN', domainCode: 'REJECTED_INVALID_PIN', rawCode: raw, userMessage: 'The buyer KRA PIN was rejected. Check the PIN and correct the customer details before retrying.', retryable: false,
  };
  if (/ERR_ORIGINAL_INV_NOT_FOUND|ORIGINAL_INV_NOT_FOUND/.test(token) || ste2 === 0x3a) return {
    code: 'ERR_ORIGINAL_INV_NOT_FOUND', domainCode: 'REJECTED_INVALID_ORIGINAL_INVOICE', rawCode: raw, userMessage: 'The original CU invoice was not found. Check the invoice number before issuing this credit note.', retryable: false,
  };
  if (/ERR_PAPER_OUT|PAPER_OUT/.test(token) || ste1 === 0x31) return {
    code: 'ERR_PAPER_OUT', domainCode: 'DEVICE_PAPER_OUT', rawCode: raw, userMessage: 'The Tremol G03 is out of paper. Load paper, then retry the invoice.', retryable: true,
  };
  if (/ERR_FISCAL_MEMORY_FULL|FISCAL_MEMORY_FULL/.test(token)) return {
    code: 'ERR_FISCAL_MEMORY_FULL', domainCode: 'DEVICE_MEMORY_FULL', rawCode: raw, userMessage: 'The Tremol G03 fiscal memory is full. Complete the required KRA sync or contact device support.', retryable: false,
  };
  if (ste1 === 0x38) return {
    code: 'ERR_FISCAL_MEMORY_FULL', domainCode: 'DEVICE_MEMORY_FULL', rawCode: raw, userMessage: 'The Tremol G03 reported a fiscal memory failure. Stop fiscal sales and contact the device supplier.', retryable: false,
  };
  if (/ERR_OFFLINE_BUFFER_FULL|OFFLINE_BUFFER_FULL/.test(token) || ste1 === 0x3e) return {
    code: 'ERR_OFFLINE_BUFFER_FULL', domainCode: 'DEVICE_MEMORY_FULL', rawCode: raw, userMessage: 'The Tremol G03 electronic journal overflowed. Stop fiscal sales and contact device support.', retryable: false,
  };
  return {
    code: 'ERR_DEVICE_ERROR', domainCode: 'DEVICE_ERROR', rawCode: raw,
    userMessage: detail ? `The Tremol G03 rejected this operation: ${detail.slice(0, 240)}` : `The Tremol G03 rejected this operation (error ${raw || 'unknown'}).`,
    retryable: false,
  };
}

export class TremolG03CommandError extends IntegrationError {
  readonly fiscalCode: TremolG03ErrorCode;
  constructor(info: TremolG03ErrorInfo, body?: unknown) {
    super(info.userMessage, info.retryable ? 503 : 422, { code: info.domainCode, deviceCode: info.code, rawCode: info.rawCode, retryable: info.retryable, body }, info.retryable);
    this.fiscalCode = info.code;
  }
}

export interface TremolG03Health {
  cuSerialNumber: string;
  fiscalMemoryNumber?: string;
  /** Only populated when the CU itself reports a model; the selected form profile is not device identification. */
  model?: string;
  configuredDeviceType?: 'G03_TYPE_B' | 'G03_TYPE_C';
  firmwareVersion?: string;
  deviceDateTime?: string;
  clockDriftSeconds?: number;
  clockWarning: boolean;
  vatRates: Record<G03VatClass, number>;
  statusFlags: { isOnline: boolean | null; paperOk: boolean | null; zReportRequired: boolean | null; openReceipt: boolean | null };
}

export type TremolG03Lookup = { found: true; signature: TimsSignature } | { found: false };

function zfpNumericCode(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const text = String(value ?? '').trim();
  if (/^0x[\da-f]+$/i.test(text)) return Number.parseInt(text.slice(2), 16);
  if (/^[\da-f]{2}$/i.test(text) && /[a-f]/i.test(text)) return Number.parseInt(text, 16);
  const n = Number(text);
  return Number.isFinite(n) ? n : -1;
}

function decodeXml(value: string) {
  return value.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/** ZFP replies may put result fields on the root Res element or in nested Res Name/Value elements. */
export function parseZfp(xml: string): TremolAnswer {
  const raw = xml.trim().replace(/^\uFEFF/, '');
  const attrs: Record<string, string> = {};
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      const collect = (node: any, prefix = '', depth = 0) => {
        if (!node || typeof node !== 'object' || depth > 4) return;
        for (const [key, value] of Object.entries(node)) {
          const path = prefix ? `${prefix}.${key}` : key;
          if (value != null && typeof value !== 'object') { attrs[key] = String(value); attrs[path] = String(value); }
          else collect(value, path, depth + 1);
        }
      };
      collect(parsed);
      const success = attrs.Success ?? attrs.success;
      const status = attrs.Status ?? attrs.status;
      const codeStr = attrs.Code ?? attrs.code ?? attrs.ErrorCode ?? attrs.errorCode ?? attrs.Error ?? attrs.error ??
        (success != null && /^(false|no)$/i.test(success) || status != null && /^(error|failed|fail)$/i.test(status) ? '-1' : '0');
      const code = zfpNumericCode(codeStr);
      return { code: code === 0 && status != null && !/^(ok|success|0|true)$/i.test(status) ? -1 : code, attrs, raw };
    } catch { /* Continue with the XML parser for non-JSON replies. */ }
  }
  const root = raw.match(/<Res\b([^>]*)\/?\s*>/i)?.[1] ?? raw.match(/<CommandResult\b([^>]*)\/?\s*>/i)?.[1] ?? '';
  for (const match of root.matchAll(/([\w:.-]+)\s*=\s*(["'])(.*?)\2/g)) attrs[match[1]!] = decodeXml(match[3]!);
  for (const match of raw.matchAll(/<([\w:.-]+)\b([^>]*)\/?\s*>/gi)) {
    const tag = match[1]!.toLowerCase();
    const childAttrs: Record<string, string> = {};
    for (const attr of match[2]!.matchAll(/([\w:.-]+)\s*=\s*(["'])(.*?)\2/g)) childAttrs[attr[1]!.toLowerCase()] = decodeXml(attr[3]!);
    if (childAttrs.name && childAttrs.value !== undefined) attrs[childAttrs.name] = childAttrs.value;
    if (tag === 'err') for (const [key, value] of Object.entries(childAttrs)) attrs[key] = value;
  }
  for (const match of raw.matchAll(/<([\w:.-]+)\b[^>]*>([^<]*)<\/\1\s*>/gi)) {
    const tag = match[1]!.toLowerCase();
    const value = decodeXml(match[2]!.trim());
    if (value && ['message', 'com', 'baud', 'ip', 'port', 'tcp'].includes(tag)) attrs[tag] = value;
  }
  const codeStr = attrs.Code ?? attrs.code ?? '0';
  return { code: zfpNumericCode(codeStr), attrs, raw };
}

/** ZFP Lab Server must be local to the till computer or the shop network. */
function assertLocal(url: string): URL {
  let u: URL;
  try { u = new URL(url); }
  catch { throw new IntegrationError(`"${url}" is not a valid Tremol ZFP Lab Server address`, undefined, undefined, false); }
  if (!/^https?:$/.test(u.protocol) || !/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|localhost$|\[::1\]$)/.test(u.hostname)) {
    throw new IntegrationError('Tremol ZFP Lab Server must be on this computer or the shop network (for example http://127.0.0.1:4444)', undefined, undefined, false);
  }
  return u;
}

function attr(attrs: Record<string, string>, key: string) {
  const actual = Object.keys(attrs).find((name) => name.toLowerCase() === key.toLowerCase());
  return actual ? attrs[actual] : undefined;
}

function money(n: number) { return (Math.round(n * 100) / 100).toFixed(2); }
function decimal(n: number, digits = 6) { return Number(n.toFixed(digits)).toString(); }
function safeText(value: unknown, maxLength: number) {
  return String(value ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9\s]/g, '').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}
function traderReference(value: unknown) {
  const raw = String(value ?? '');
  const invoice = /^INV\/(\d+)\/\d{4}\/(\d{6})$/i.exec(raw);
  // Keep the fiscal trader reference unique and within G03's 15-character limit while the printed invoice
  // retains its complete, human-readable sequence/year/random format.
  const reference = invoice
    ? `INV${BigInt(invoice[1]!).toString(36).toUpperCase()}${invoice[2]}`
    : raw.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (!reference || reference.length > 15) throw new IntegrationError('The AfeyPOS invoice number must contain 1 to 15 letters or digits after removing special characters for the Tremol G03.', 422, { maxLength: 15 }, false);
  return reference;
}
function numberValue(v: string | undefined) {
  if (v == null) return NaN;
  const n = Number(v.replace(/%/g, '').replace(',', '.').trim());
  return Number.isFinite(n) ? n : NaN;
}

function g03ReceiptTotals(attrs: Record<string, string>): Record<G03VatClass, number> {
  return Object.fromEntries((['A', 'B', 'C', 'D', 'E'] as const).map((code) => [code, numberValue(attr(attrs, `SubtotalAmountVATG${code}`))])) as Record<G03VatClass, number>;
}

function g03TotalsSummary(totals: Record<G03VatClass, number>) {
  return (['A', 'B', 'C', 'D', 'E'] as const)
    .map((code) => `${code}=${Number.isFinite(totals[code]) ? money(totals[code]) : 'unavailable'}`)
    .join(', ');
}

function g03TotalsMatch(actual: Record<G03VatClass, number>, expected: Record<G03VatClass, number>) {
  return (['A', 'B', 'C', 'D', 'E'] as const).every((code) => Number.isFinite(actual[code]) && Math.abs(actual[code] - expected[code]) <= 0.02);
}

export function dateTimeValue(value: string | undefined): number {
  if (!value) return Number.NaN;
  const iso = Date.parse(value);
  if (Number.isFinite(iso)) return iso;
  const match = value.trim().match(/^(\d{2})-(\d{2})-(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return Number.NaN;
  const [, day, month, year, hour, minute, second = '00'] = match;
  return Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second.padStart(2, '0')}+03:00`);
}

function assertG03ClockInRange(value: string | undefined) {
  const parsed = dateTimeValue(value);
  if (!Number.isFinite(parsed)) {
    throw new IntegrationError(`Tremol G03 did not return a readable device date and time${value ? ` (received "${value}")` : ''}. No invoice was opened; correct the clock through the approved Tremol/KRA procedure, then run Test again.`, 409, { deviceDateTime: value ?? null }, false);
  }
  const driftSeconds = Math.round((parsed - Date.now()) / 1000);
  if (Math.abs(driftSeconds) > 300) {
    const direction = driftSeconds > 0 ? 'ahead of' : 'behind';
    throw new IntegrationError(`Tremol G03 clock is ${Math.floor(Math.abs(driftSeconds) / 60)} minutes ${direction} this POS computer. No invoice was opened; correct the control-unit clock through the approved Tremol/KRA procedure, then run Test again.`, 409, { deviceDateTime: value, clockDriftSeconds: driftSeconds }, false);
  }
}

// Mapping used by the generic, non-Kenya PLU adapter below. Kenya G03 uses the TSL letter mapping directly.
const TAX_RATE: Record<TaxCode, number> = { A: 0, B: 16, C: 0, D: 0, E: 8 };
const G03_STATUS_FAULTS = ['FM_Read_only', 'Printer_not_ready_overheat', 'DateTime_not_set', 'DateTime_wrong', 'RAM_reset', 'Hardware_clock_error', 'Printer_not_ready_no_paper', 'Reports_registers_Overflow', 'FM_error', 'FM_full', 'SD_card_full', 'Missing_SD_card', 'Wrong_SD_card', 'No_certificates'] as const;
const BLOCKING_STATUS = [
  'FM_Read_only', 'Power_down_in_opened_fiscal_receipt', 'Printer_not_ready_overheat', 'DateTime_not_set',
  'DateTime_wrong', 'RAM_reset', 'Hardware_clock_error', 'Printer_not_ready_no_paper', 'Reports_registers_Overflow',
  'FM_error', 'FM_full', 'SD_card_full', 'No_FM_module',
];
const PAYMENTS: Record<string, { key: string; terms: string[] }> = {
  '02': { key: 'credit', terms: ['credit', 'account'] }, '04': { key: 'bank', terms: ['bank', 'transfer'] },
  '05': { key: 'card', terms: ['card', 'visa', 'master', 'debit'] }, '06': { key: 'mobile money', terms: ['mobile', 'mpesa', 'm-pesa'] },
  '07': { key: 'other', terms: ['other', 'voucher', 'loyalty'] },
};

const TREMOL_SEQUENCE_LOCKS = new Map<string, Promise<void>>();

async function withTremolSequenceLock<T>(key: string, action: () => Promise<T>): Promise<T> {
  const previous = TREMOL_SEQUENCE_LOCKS.get(key) ?? Promise.resolve();
  let release!: () => void;
  const turn = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => turn);
  TREMOL_SEQUENCE_LOCKS.set(key, tail);
  await previous;
  try { return await action(); }
  finally { release(); if (TREMOL_SEQUENCE_LOCKS.get(key) === tail) TREMOL_SEQUENCE_LOCKS.delete(key); }
}

export class TremolZfpClient {
  constructor(private cfg: TremolConfig) {}

  private base() { return assertLocal(this.cfg.url || 'http://127.0.0.1:4444/'); }
  private redactSensitive(value: string) {
    return [this.cfg.operatorPass, this.cfg.devicePassword].filter((secret): secret is string => Boolean(secret)).reduce((message, secret) => message.replaceAll(secret, '[redacted]').replaceAll(encodeURIComponent(secret), '[redacted]'), value);
  }
  private sequenceKey() { return this.base().origin; }

  /** Apply the selected serial/TCP connection through ZFPLabServer. This is a configuration command, not a fiscal command. */
  private async ensureDeviceSettings() {
    if (!this.cfg.linkMode) return;
    const args: Record<string, string | number> = this.cfg.linkMode === 'tcp'
      ? { tcp: 1, ip: this.cfg.deviceIp ?? '', port: this.cfg.devicePort ?? 8000, password: this.cfg.devicePassword ?? '', keepPortOpen: this.cfg.keepPortOpen === false ? 0 : 1 }
      : { tcp: 0, com: this.cfg.comPort ?? '', baud: this.cfg.baudRate ?? 115200, keepPortOpen: this.cfg.keepPortOpen === false ? 0 : 1 };
    await this.command('settings', args);
  }
  private async readStatusWithReconnect() {
    await this.ensureDeviceSettings();
    try { return await this.readStatus(); }
    catch (err) {
      if (!this.cfg.linkMode) throw err;
      await this.ensureDeviceSettings();
      return this.readStatus();
    }
  }
  private timeout() { return Math.min(120, Math.max(5, Number(this.cfg.timeoutSeconds) || 30)) * 1000; }

  /** Direct API form: GET /Command(Name=value,Name=value). */
  async command(name: string, args: Record<string, string | number> = {}): Promise<TremolAnswer> {
    const base = this.base();
    const query = Object.entries(args).map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`).join(',');
    const target = new URL(`${name}(${query})`, base);
    let response: Response;
    try { response = await fetch(target, { signal: AbortSignal.timeout(this.timeout()) }); }
    catch (err) {
      const classified = classifyTransportError(err, `Tremol ZFP Lab Server at ${base.origin}`);
      const readOnly = /^(settings|finddevice|read)/i.test(name);
      if (readOnly) throw new FiscalDisconnectedError(`Tremol ZFP Lab Server did not complete the read-only ${name} command; retry is safe`);
      classified.message = this.redactSensitive(classified.message);
      throw classified;
    }
    const readOnly = /^(settings|finddevice|read)/i.test(name);
    let text: string;
    try { text = await response.text(); }
    catch {
      if (readOnly) throw new FiscalDisconnectedError(`Tremol ZFP Lab Server lost the read-only ${name} response; retry is safe`);
      throw new FiscalUncertainError(`Tremol ZFP Lab Server lost the ${name} response; the device may have accepted it. Check the device journal before retrying.`, { command: name, status: response.status });
    }
    if (!response.ok) {
      if (readOnly) throw new FiscalDisconnectedError(`Tremol ZFP Lab Server answered HTTP ${response.status} for the read-only ${name} command; retry is safe`);
      if (response.status >= 500) throw new FiscalUncertainError(`Tremol ZFP Lab Server answered HTTP ${response.status} after ${name}; the device may have accepted it. Check the device journal before retrying.`, { command: name, status: response.status });
      throw new IntegrationError(`Tremol ZFP Lab Server answered HTTP ${response.status} for ${name}`, response.status, this.redactSensitive(text).slice(0, 500), false);
    }
    const result = parseZfp(text);
    if (result.code !== 0) {
      const rawCode = attr(result.attrs, 'errorCode') ?? attr(result.attrs, 'Code') ?? String(result.code);
      const rawWhy = this.redactSensitive(attr(result.attrs, 'Technical') ?? attr(result.attrs, 'Message') ?? attr(result.attrs, 'error') ?? `device error ${rawCode}`);
      const why = readOnly ? 'device error ' + result.code : this.cfg.devicePassword ? rawWhy.replaceAll(this.cfg.devicePassword, '[redacted]').replaceAll(encodeURIComponent(this.cfg.devicePassword), '[redacted]') : rawWhy;
      const details = readOnly ? { code: result.code } : this.redactSensitive(result.raw).slice(0, 500);
      const mapped = mapTremolG03Error(rawCode, rawWhy, { ste1: attr(result.attrs, 'STE1'), ste2: attr(result.attrs, 'STE2') });
      if (mapped.code !== 'ERR_DEVICE_ERROR') {
        if (mapped.code === 'ERR_PAPER_OUT') {
          if (readOnly) {
            const error = new FiscalDisconnectedError(mapped.userMessage, { code: mapped.domainCode, deviceCode: mapped.code, rawCode: mapped.rawCode, response: details });
            (error as any).fiscalCode = mapped.code;
            throw error;
          }
          throw new FiscalUncertainError(`${mapped.userMessage} The command was rejected after a fiscal sequence began; check the receipt state and journal before retrying.`, { code: mapped.domainCode, deviceCode: mapped.code, rawCode: mapped.rawCode, command: name, response: details });
        }
        throw new TremolG03CommandError(mapped, { command: name, response: details });
      }
      throw new IntegrationError(`Tremol device refused ${name}: ${why}`, 422, details, false);
    }
    return result;
  }

  async readVersion() { return this.command('ReadVersion'); }
  async readStatus() { return this.command('ReadStatus'); }
  async readSerialAndFiscalNums() { return this.command('ReadSerialAndFiscalNums'); }
  async findDevice() { return withTremolSequenceLock(this.sequenceKey(), () => this.command('finddevice')); }
  async readLastReceiptNum() { return this.command('ReadLastReceiptNum'); }
  async readVatRates() { return this.command('ReadVATrates'); }
  /** Reads the HS list programmed in the G03 using the supplied Kenya SDK commands. */
  async readHSCodes() {
    return withTremolSequenceLock(this.sequenceKey(), () => this.readHSCodesExclusive());
  }

  private async readHSCodesExclusive() {
    const flags = await this.g03Status();
    if (flags.openReceipt) throw new IntegrationError('Cannot read the G03 HS list while a receipt is open. Finish or reconcile that receipt first.', 409, { code: 'ERR_OPEN_RECEIPT' }, false);
    const countAnswer = await this.command('ReadHScodeNumber');
    const count = numberValue(attr(countAnswer.attrs, 'HScodesNumber'));
    if (!Number.isInteger(count) || count < 0 || count > 9999) throw new IntegrationError('The G03 returned an invalid HS-code count from ReadHScodeNumber.', 502, countAnswer.attrs, false);
    const codes: G03HsCode[] = [];
    for (let number = 1; number <= count; number++) {
      const answer = await this.command('ReadHScode', { HS_Number: number });
      const code = String(attr(answer.attrs, 'HS_Code') ?? '').trim();
      const name = String(attr(answer.attrs, 'HS_Name') ?? '').trim();
      const exempt = attr(answer.attrs, 'OptionTaxable') === '1';
      const vatRate = numberValue(attr(answer.attrs, 'VAT_Rate'));
      // Preserve a programmed blank-code row: the old POS exposes this as
      // "16: NO HS CODE". Empty, zero-rate unused rows are not useful choices.
      if (!code && !(name || exempt || (Number.isFinite(vatRate) && vatRate > 0))) continue;
      codes.push({ number, code, name, exempt, unit: String(attr(answer.attrs, 'MesureUnit') ?? '').trim(), vatRate });
    }
    const value = { codes, vatRates: await this.g03VatGroups() };
    const cacheKey = `${this.sequenceKey()}|${this.cfg.cuSerial ?? ''}`;
    g03HsCache.set(cacheKey, { at: Date.now(), value });
    return value;
  }

  private async g03HSCodesForSale() {
    const cacheKey = `${this.sequenceKey()}|${this.cfg.cuSerial ?? ''}`;
    const cached = g03HsCache.get(cacheKey);
    if (cached && Date.now() - cached.at < G03_HS_CACHE_MS) return cached.value;
    return this.readHSCodesExclusive();
  }

  private g03HsConfigurationSupportsInvoice(invoice: EtrInvoice, groups: G03VatClass[], codes: G03HsCode[]) {
    return invoice.items.every((line, index) => {
      const code = String(line.hsCode ?? '').trim();
      if (!code) return this.g03BlankHsSupportsLine(line, groups[index]!, codes);
      if (!/^\d{4}\.\d{2}\.\d{2}$/.test(code)) return false;
      const hs = codes.find((item) => item.code.toUpperCase() === code.toUpperCase());
      return Boolean(hs && Math.abs(hs.vatRate - Number(line.taxRate)) < 0.001 && hs.exempt === (groups[index] === 'E'));
    });
  }
  /** A blank HS is usable only when the CU has a matching blank-code row for this rate/treatment. */
  private g03BlankHsSupportsLine(line: EtrInvoice['items'][number], group: G03VatClass, codes: G03HsCode[]) {
    return codes.some((hs) => !hs.code
      && Math.abs(hs.vatRate - Number(line.taxRate)) < 0.001
      && hs.exempt === (group === 'E'));
  }

  async readPlu(plu: string) { return this.command('ReadPLUallData', { PLUNum: plu }); }
  async readPayments() { return this.command('ReadPayments'); }
  async readCurrentReceiptInfo() { return this.command('ReadCurrentReceiptInfo'); }

  async initialize() {
    return withTremolSequenceLock(this.sequenceKey(), () => this.initializeExclusive());
  }

  private async initializeExclusive() {
    // The G03 settings call is read/configuration-only. Probe status after applying it so a restarted ZFPLabServer
    // can be safely reconnected before any invoice command is sent.
    const status = await this.readStatusWithReconnect();
    const [version, serial] = await Promise.all([this.readVersion(), this.readSerialAndFiscalNums()]);
    return {
      model: attr(version.attrs, 'Model'),
      serial: attr(serial.attrs, 'SerialNumber') ?? this.cfg.cuSerial,
      fiscalMemory: attr(serial.attrs, 'FMNumber'),
      status: status.attrs,
    };
  }

  /** Kenya G03 handshake. The ordering follows the supplied G03 profile; it is read-only apart from ZFP settings. */
  async initializeG03(): Promise<TremolG03Health> {
    return withTremolSequenceLock(this.sequenceKey(), async () => {
      await this.ensureDeviceSettings();
      const statusAnswer = await this.command('ReadStatus');
      const serialAnswer = await this.command('ReadCUnumbers');
      const versionAnswer = await this.command('ReadVersion');
      const dateAnswer = await this.command('ReadDateTime');
      const receiptAnswer = await this.command('ReadCurrentReceiptInfo');
      const vatRates = await this.g03VatGroups();
      const cuSerialNumber = attr(serialAnswer.attrs, 'SerialNumber')?.trim() ?? '';
      if (!cuSerialNumber) throw new FiscalDisconnectedError('The G03 answered but ReadCUnumbers did not return its CU serial number.');
      if (this.cfg.cuSerial && this.cfg.cuSerial.trim() !== cuSerialNumber) {
        throw new IntegrationError(`The connected G03 CU serial ${cuSerialNumber} does not match the configured unit ${this.cfg.cuSerial}. No invoice was opened.`, 409, { expected: this.cfg.cuSerial, actual: cuSerialNumber }, false);
      }
      const deviceDateTime = attr(dateAnswer.attrs, 'DateTime');
      const parsedDeviceDate = dateTimeValue(deviceDateTime);
      const clockDriftSeconds = Number.isFinite(parsedDeviceDate) ? Math.round((parsedDeviceDate - Date.now()) / 1000) : undefined;
      return {
        cuSerialNumber,
        model: attr(versionAnswer.attrs, 'Model'),
        configuredDeviceType: this.cfg.deviceType,
        firmwareVersion: attr(versionAnswer.attrs, 'Version'),
        deviceDateTime,
        clockDriftSeconds,
        clockWarning: clockDriftSeconds === undefined || Math.abs(clockDriftSeconds) > 300,
        vatRates,
        statusFlags: this.g03StatusFlags(statusAnswer.attrs, receiptAnswer.attrs),
      };
    });
  }

  private g03StatusFlags(attrs: Record<string, string>, receipt: Record<string, string> = {}): TremolG03Health['statusFlags'] {
    const bool = (...keys: string[]): boolean | null => {
      const value = keys.map((key) => attr(attrs, key)).find((v) => v !== undefined);
      if (value === undefined) return null;
      if (/^(true|1|yes|ok|online)$/i.test(value.trim())) return true;
      if (/^(false|0|no|error|offline)$/i.test(value.trim())) return false;
      return null;
    };
    const receiptOpen = attr(receipt, 'OptionIsReceiptOpened') ?? attr(attrs, 'Opened_Fiscal_Receipt');
    return {
      // ReadStatus is itself the connectivity check. Paper and missing-Z conditions are returned as STE bytes
      // when a fiscal command is attempted; they are not standalone booleans in this Kenya protocol.
      isOnline: true,
      paperOk: null,
      zReportRequired: null,
      openReceipt: receiptOpen === undefined ? null : /^(1|true|yes)$/i.test(receiptOpen.trim()),
    };
  }

  private async g03Status() {
    await this.ensureDeviceSettings();
    const status = await this.command('ReadStatus');
    const receipt = await this.command('ReadCurrentReceiptInfo');
    const serial = await this.command('ReadCUnumbers');
    const actualSerial = attr(serial.attrs, 'SerialNumber')?.trim() ?? '';
    if (!actualSerial) throw new FiscalDisconnectedError('The G03 answered but ReadCUnumbers did not return its CU serial number.');
    if (this.cfg.cuSerial && this.cfg.cuSerial.trim() !== actualSerial) {
      throw new IntegrationError(`The connected G03 CU serial ${actualSerial} does not match the configured unit ${this.cfg.cuSerial}. No invoice was opened.`, 409, { expected: this.cfg.cuSerial, actual: actualSerial }, false);
    }
    const flags = this.g03StatusFlags(status.attrs, receipt.attrs);
    if (flags.openReceipt === null) throw new IntegrationError('Tremol G03 did not return OptionIsReceiptOpened. No invoice was opened.', 502, receipt.attrs, false);
    const faults = G03_STATUS_FAULTS.filter((key) => attr(status.attrs, key) === '1');
    if (faults.length) throw new IntegrationError(`Tremol G03 is not ready: ${faults.join(', ')}. No invoice was opened.`, 409, status.attrs, false);
    return flags;
  }

  private validateG03Invoice(invoice: EtrInvoice) {
    if (invoice.type !== 'sale' && invoice.type !== 'credit_note') throw new FiscalUnsupportedError('TIMS invoice type', 'Tremol G03');
    if (invoice.type === 'credit_note' && !/^\d{19}$/.test(String(invoice.relevantInvoiceNumber ?? '').trim())) {
      throw new IntegrationError('A Tremol G03 credit note requires the original 19-digit CU invoice number.', 422, { code: 'REJECTED_INVALID_ORIGINAL_INVOICE', deviceCode: 'ERR_ORIGINAL_INV_NOT_FOUND' }, false);
    }
    const buyerPin = String(invoice.buyer?.pin ?? '').trim().toUpperCase();
    if (buyerPin && !/^[AP]\d{9}[A-Z]$/i.test(buyerPin)) {
      throw new TremolG03CommandError(mapTremolG03Error('ERR_INVALID_BUYER_PIN'));
    }
    if (!invoice.items?.length) throw new IntegrationError('Tremol G03 cannot sign an empty invoice.', 422, undefined, false);
    return { buyerPin, traderInvNum: traderReference(invoice.invoiceNumber) };
  }

  private async openG03Invoice(invoice: EtrInvoice, buyerPin: string, traderInvNum: string) {
    const customer = {
      CompanyName: safeText(invoice.buyer?.name, 30), ClientPINnum: buyerPin.slice(0, 14),
      HeadQuarters: '', Address: safeText(this.cfg.buyerAddress, 30), PostalCodeAndCity: safeText(this.cfg.buyerCity, 30), ExemptionNum: '',
    };
    const open = () => invoice.type === 'credit_note'
      ? this.command('OpenCreditNoteWithFreeCustomerData', { ...customer, RelatedInvoiceNum: invoice.relevantInvoiceNumber!, TraderSystemInvNum: traderInvNum })
      : buyerPin || customer.CompanyName
        ? this.command('OpenInvoiceWithFreeCustomerData', { ...customer, TraderSystemInvNum: traderInvNum })
        : this.command('OpenReceipt', { OptionReceiptFormat: 1, TraderSystemInvNum: traderInvNum });
    try { return await open(); }
    catch (err: any) {
      if (err instanceof TremolG03CommandError && err.fiscalCode === 'ERR_OPEN_RECEIPT') {
        throw new FiscalUncertainError('The Tremol G03 refused to open a new receipt because one is already open. No receipt was cancelled or resent. Check the electronic journal and reconcile the open receipt before continuing.', { code: 'ERR_OPEN_RECEIPT' });
      }
      throw err;
    }
  }

  private async g03VatGroups(): Promise<Record<G03VatClass, number>> {
    const answer = await this.readVatRates();
    const rates = Object.fromEntries((['A', 'B', 'C', 'D', 'E'] as const).map((code) => [code, numberValue(attr(answer.attrs, `VATrate${code}`))])) as Record<G03VatClass, number>;
    const missing = (['A', 'B', 'C', 'D', 'E'] as const).filter((code) => !Number.isFinite(rates[code]));
    if (missing.length) throw new IntegrationError(`Tremol G03 did not return configured VAT rates for groups ${missing.join(', ')}. No invoice was opened.`, 409, answer.attrs, false);
    return rates;
  }

  private g03VatGroupFor(line: EtrInvoice['items'][number], rates: Record<G03VatClass, number>): G03VatClass {
    const taxCode = String(line.taxCode ?? '').trim().toUpperCase();
    const rate = Number(line.taxRate);
    if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
      throw new IntegrationError(`Product ${line.name || 'item'} has an invalid VAT percentage (${String(line.taxRate)}%). No invoice was opened.`, 422, { taxCode, rate: line.taxRate }, false);
    }

    // TSL G03 profile (page 20): A=16%, B=8%, C=0% zero-rated,
    // D=other programmed rates, E=exempt. Only the zero-percent classes need
    // the product tax treatment to distinguish C, D and E. This is not a KRA
    // tax-code-to-device mapping; positive percentages select by the product rate.
    let group: G03VatClass;
    if (Math.abs(rate - 16) < 0.001) group = 'A';
    else if (Math.abs(rate - 8) < 0.001) group = 'B';
    else if (rate > 0) group = 'D';
    else if (taxCode === 'A') group = 'E'; // exempt product
    else if (taxCode === 'C') group = 'C'; // zero-rated product
    else if (taxCode === 'D') group = 'D'; // non-VAT/other product
    else {
      throw new IntegrationError(`Product ${line.name || 'item'} is set to 0% but its tax treatment is not identified as zero-rated, exempt, or other. Set the product tax category before sending it to the G03. No invoice was opened.`, 422, { taxCode, rate }, false);
    }

    const deviceRate = rates[group];
    if (!Number.isFinite(deviceRate) || Math.abs(deviceRate - rate) > 0.001) {
      throw new IntegrationError(`Product ${line.name || 'item'} is set to ${rate}% VAT, which selects G03 class ${group}; the connected CU has class ${group} set to ${Number.isFinite(deviceRate) ? `${deviceRate}%` : 'an unreadable rate'}. Set the G03 class rate to ${rate}% in the approved device configuration, then run Test again. No invoice was opened.`, 409, { group, productRate: rate, deviceRate, deviceRates: rates, taxCode }, false);
    }
    return group;
  }

  private validateG03Amounts(invoice: EtrInvoice) {
    const sum = (values: number[]) => Math.round(values.reduce((total, value) => total + value, 0) * 100) / 100;
    const itemGross = sum(invoice.items.map((line) => Number(line.total)));
    const itemTax = sum(invoice.items.map((line) => Number(line.taxAmount)));
    const itemTaxable = Math.round((itemGross - itemTax) * 100) / 100;
    if ([itemGross, itemTax, itemTaxable, invoice.totals.total, invoice.totals.tax, invoice.totals.taxable].some((value) => !Number.isFinite(Number(value)))) {
      throw new IntegrationError('Tremol G03 invoice has a missing or invalid taxable, VAT, or gross total. No invoice was opened.', 422, undefined, false);
    }
    if (Math.abs(itemGross - invoice.totals.total) > 0.02 || Math.abs(itemTax - invoice.totals.tax) > 0.02 || Math.abs(itemTaxable - invoice.totals.taxable) > 0.02) {
      throw new IntegrationError(`Tremol G03 invoice totals do not balance: item gross ${money(itemGross)}, taxable ${money(itemTaxable)}, VAT ${money(itemTax)}; invoice gross ${money(invoice.totals.total)}, taxable ${money(invoice.totals.taxable)}, VAT ${money(invoice.totals.tax)}. No invoice was opened.`, 422, undefined, false);
    }
    for (const line of invoice.items) {
      const price = Number(line.unitPrice), quantity = Number(line.quantity), discount = Number(line.discount ?? 0), total = Number(line.total), tax = Number(line.taxAmount), rate = Number(line.taxRate);
      const code = String(line.taxCode ?? '').toUpperCase() as TaxCode;
      if (!/^[ABCDE]$/.test(code)) {
        throw new IntegrationError(`Product ${line.name || 'item'} has no recognized tax treatment. No invoice was opened.`, 422, { taxCode: code, rate }, false);
      }
      const calculatedGross = Math.round((price * quantity - discount) * 100) / 100;
      const calculatedTax = Math.round((total - total / (1 + rate / 100)) * 100) / 100;
      if (![price, quantity, discount, total, tax, rate].every(Number.isFinite) || quantity <= 0 || Math.abs(calculatedGross - total) > 0.02 || Math.abs(calculatedTax - tax) > 0.02) {
        throw new IntegrationError(`Tremol G03 amounts for ${line.name || 'item'} do not balance. Check its unit price, quantity, discount, tax rate and VAT-inclusive total. No invoice was opened.`, 422, undefined, false);
      }
    }
    const grouped = new Map<string, { code: string; rate: number; taxable: number; tax: number }>();
    for (const line of invoice.items) {
      const key = `${line.taxCode}:${Number(line.taxRate).toFixed(2)}`;
      const existing = grouped.get(key) ?? { code: line.taxCode, rate: line.taxRate, taxable: 0, tax: 0 };
      existing.taxable += line.total - line.taxAmount;
      existing.tax += line.taxAmount;
      grouped.set(key, existing);
    }
    for (const row of invoice.totals.byTax) {
      const key = `${row.code}:${Number(row.rate).toFixed(2)}`;
      const actual = grouped.get(key);
      if (!actual || Math.abs(actual.taxable - row.taxable) > 0.02 || Math.abs(actual.tax - row.tax) > 0.02) {
        throw new IntegrationError(`Tremol G03 VAT breakdown for KRA tax type ${row.code} does not match the invoice lines. No invoice was opened.`, 422, undefined, false);
      }
      grouped.delete(key);
    }
    if (grouped.size) throw new IntegrationError('Tremol G03 invoice VAT breakdown is missing one or more tax groups. No invoice was opened.', 422, undefined, false);
  }

  private g03Signature(attrs: Record<string, string>, traderSystemInvoiceNo: string, signedAt = ''): TimsSignature {
    const cuInvoiceNo = attr(attrs, 'InvoiceNum')?.trim();
    const qrUrl = attr(attrs, 'QRcode')?.trim();
    if (!cuInvoiceNo || !/^\d{19}$/.test(cuInvoiceNo) || /^0{19}$/.test(cuInvoiceNo) || !qrUrl || /^[\s0]+$/.test(qrUrl)) {
      throw new FiscalUncertainError(`Tremol G03 may have signed ${traderSystemInvoiceNo}, but its reply did not include both the CU invoice number and QR code. Check the device before retrying.`, attrs);
    }
    const cuSerial = this.cfg.cuSerial ?? '';
    return {
      cuInvoiceNo,
      cuSerial,
      qrUrl,
      intrlData: '',
      rcptSign: '',
      sdcDateTime: signedAt,
      sdcId: cuSerial,
    };
  }

  /** Signs a Kenya G03 invoice while the TIMS service holds the cross-process device lease. */
  async signG03Invoice(invoice: EtrInvoice): Promise<TimsSignature> {
    return withTremolSequenceLock(this.sequenceKey(), () => this.signG03InvoiceExclusive(invoice));
  }

  private async signG03InvoiceExclusive(invoice: EtrInvoice): Promise<TimsSignature> {
    const { buyerPin, traderInvNum } = this.validateG03Invoice(invoice);
    this.validateG03Amounts(invoice);
    const flags = await this.g03Status();
    if (flags.openReceipt) throw new FiscalUncertainError('The Tremol G03 already has an open receipt. Afey POS did not cancel it or start another invoice. Check the electronic journal and reconcile before retrying.', { code: 'ERR_OPEN_RECEIPT' });
    // Keep the G03's KRA timestamp in sync with the shop computer before opening an irreversible fiscal receipt.
    assertG03ClockInRange(attr((await this.command('ReadDateTime')).attrs, 'DateTime'));
    // Read actual G03 rates before OpenReceipt. Select the documented class from each
    // product's own percentage and refuse to open if the CU's programmed rate differs.
    const deviceVatRates = await this.g03VatGroups();
    const deviceGroupByLine = invoice.items.map((line) => this.g03VatGroupFor(line, deviceVatRates));
    let hsConfiguration = await this.g03HSCodesForSale();
    // Refresh a cached list if it cannot support this invoice. This catches HS
    // changes made directly on the CU and avoids reporting a stale preflight error.
    if (!this.g03HsConfigurationSupportsInvoice(invoice, deviceGroupByLine, hsConfiguration.codes)) {
      hsConfiguration = await this.readHSCodesExclusive();
    }
    // A blank HSCode is valid only when the CU itself has a blank-code row
    // with the product's exact rate and taxable/exempt treatment.
    const invalidHsIndex = invoice.items.findIndex((line, index) => {
      const code = String(line.hsCode ?? '').trim();
      if (!code) return !this.g03BlankHsSupportsLine(line, deviceGroupByLine[index]!, hsConfiguration.codes);
      if (!/^\d{4}\.\d{2}\.\d{2}$/.test(code)) return true;
      const hs = hsConfiguration.codes.find((item) => item.code.toUpperCase() === code.toUpperCase());
      if (!hs || Math.abs(hs.vatRate - Number(line.taxRate)) > 0.001) return true;
      return hs.exempt !== (deviceGroupByLine[index] === 'E');
    });
    if (invalidHsIndex >= 0) {
      const invalidHs = invoice.items[invalidHsIndex]!;
      const group = deviceGroupByLine[invalidHsIndex];
      const hsCode = String(invalidHs.hsCode ?? '').trim();
      const actualHs = hsConfiguration.codes.find((item) => item.code.toUpperCase() === hsCode.toUpperCase());
      const explanation = !hsCode
        ? `The CU has no blank-code ${group === 'E' ? 'exempt' : 'taxable'} HS row programmed at ${Number(invalidHs.taxRate).toFixed(2)}% for class ${group}.`
        : !/^\d{4}\.\d{2}\.\d{2}$/.test(hsCode)
          ? `HS code ${hsCode} is not in XXXX.XX.XX format.`
          : !actualHs
            ? `HS code ${hsCode} is not programmed in this G03.`
            : actualHs.exempt !== (group === 'E')
              ? `HS code ${hsCode} is programmed as ${actualHs.exempt ? 'exempt' : 'taxable'}, which does not match this product's class ${group}.`
              : `HS code ${hsCode} is programmed at ${actualHs.vatRate.toFixed(2)}% on the G03, but this product is ${Number(invalidHs.taxRate).toFixed(2)}%.`;
      throw new IntegrationError(`Cannot send ${invalidHs.name || 'this item'} to the Tremol G03: ${explanation} Assign a matching G03 HS code or configure the CU's "NO HS CODE" row, then retry. The receipt was not opened.`, 422, { item: invalidHs.name, hsCode: hsCode || null, expectedG03Class: group, productVatRate: invalidHs.taxRate, programmedHs: actualHs ?? null }, false);
    }
    await this.openG03Invoice(invoice, buyerPin, traderInvNum);
    try {
      const sentLines: { name: string; hsCode: string; price: string; quantity: string; discountPercent: string; response: Record<string, string> }[] = [];
      for (const [index, line] of invoice.items.entries()) {
        const name = safeText(line.name, 36);
        const price = Math.round(Number(line.unitPrice) * 100) / 100;
        const quantity = Number(Number(line.quantity).toFixed(3));
        const discountAmount = Math.round(Number(line.discount ?? 0) * 100) / 100;
        const hsCode = String(line.hsCode ?? '').trim().replace(/[^\d.]/g, '').slice(0, 10);
        if (!name || !Number.isFinite(price) || price < 0 || !Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(discountAmount) || discountAmount < 0) {
          throw new IntegrationError(`Tremol G03 received an invalid line item (${line.name || 'unnamed item'}).`, 422, undefined, false);
        }
        if (hsCode && !/^\d{4}\.\d{2}\.\d{2}$/.test(hsCode)) throw new IntegrationError(`Tremol G03 HS code for ${name} must use XXXX.XX.XX format.`, 422, undefined, false);
        const gross = Math.round(price * quantity * 100) / 100;
        const discountPercent = gross > 0 ? Number((discountAmount / gross * 100).toFixed(2)) : 0;
        if (discountPercent > 100) throw new IntegrationError(`Tremol G03 discount for ${name} exceeds the line total.`, 422, undefined, false);
        // This is the working Kenya command used by the previous POS. The CU's
        // programmed HS-to-VAT table chooses the class; the SDK's plain variant
        // only declares class A. The readback below verifies each resulting class.
        const priceArg = decimal(price, 2);
        const quantityArg = decimal(quantity, 3);
        const discountArg = discountPercent > 0 ? decimal(-discountPercent, 2) : '0';
        const lineAnswer = await this.command('SellPLUfromExtDB_HS', {
          NamePLU: name,
          Price: priceArg,
          HSCode: hsCode,
          Quantity: quantityArg,
          DiscAddP: discountArg,
        });
        // Use the vendor SDK's decimal-string style (e.g. Price=2, Quantity=1, DiscAddP=0)
        // and retain each acknowledgement so a Code 0 / no-line CU mismatch is diagnosable.
        sentLines.push({ name, hsCode, price: priceArg, quantity: quantityArg, discountPercent: discountArg, response: lineAnswer.attrs });
      }
      // TSL's workflow requires ReadStatus after the line loop, followed by the
      // VAT read and current-receipt totals check before CloseReceipt.
      const postedStatus = await this.readStatus();
      const postedFaults = G03_STATUS_FAULTS.filter((key) => attr(postedStatus.attrs, key) === '1');
      if (postedFaults.length) throw new IntegrationError(`Tremol G03 reported ${postedFaults.join(', ')} after posting invoice lines. The receipt will be cancelled before closing.`, 409, postedStatus.attrs, false);
      const postedVatRates = await this.g03VatGroups();
      const changedRates = (['A', 'B', 'C', 'D', 'E'] as const)
        .filter((code) => Math.abs(postedVatRates[code] - deviceVatRates[code]) > 0.001);
      if (changedRates.length) throw new IntegrationError(`Tremol G03 VAT rates changed during the open receipt for group(s) ${changedRates.join(', ')}. The receipt will be cancelled before closing.`, 409, { before: deviceVatRates, after: postedVatRates }, false);
      const current = await this.readCurrentReceiptInfo();
      const expectedByClass: Record<G03VatClass, number> = { A: 0, B: 0, C: 0, D: 0, E: 0 };
      for (const [index, line] of invoice.items.entries()) expectedByClass[deviceGroupByLine[index]!] += Number(line.total);
      if (attr(current.attrs, 'OptionIsReceiptOpened') !== '1') throw new IntegrationError('Tremol G03 no longer reports the invoice as open before CloseReceipt. It was not marked signed.', 409, current.attrs, false);
      const actualByClass = g03ReceiptTotals(current.attrs);
      const mismatchedGroups = (['A', 'B', 'C', 'D', 'E'] as const).filter((code) =>
        !Number.isFinite(actualByClass[code]) || Math.abs(actualByClass[code] - expectedByClass[code]) > 0.02,
      );
      if (mismatchedGroups.length) {
        const mappingChecks = mismatchedGroups
          .filter((code) => expectedByClass[code] > 0)
          .map((code) => {
            const items = invoice.items
              .map((line, index) => ({ line, group: deviceGroupByLine[index] }))
              .filter((entry) => entry.group === code)
              .map(({ line }) => `${safeText(line.name, 36) || 'item'} [HS ${String(line.hsCode ?? '').trim() || 'missing'}, product VAT ${Number(line.taxRate).toFixed(2)}%]`)
              .join('; ');
            return `Class ${code} expected ${money(expectedByClass[code])} from ${items || 'invoice lines'}, but the CU read ${Number.isFinite(actualByClass[code]) ? money(actualByClass[code]) : 'no value'}`;
          });
        throw new IntegrationError(
          `Tremol VAT totals do not match before CloseReceipt. Expected by group: ${g03TotalsSummary(expectedByClass)}; CU readback: ${g03TotalsSummary(actualByClass)}. ${mappingChecks.join('. ')}. ZFPLabServer may return Code 0 while the CU does not add the item; verify each listed HS code is programmed to the expected G03 VAT class and that the CU is using the matching configuration. The receipt will be cancelled.`,
          422,
          { mismatchedGroups, expectedByClass, actualByClass, mappingChecks, items: invoice.items.map((line, index) => ({ name: safeText(line.name, 36), hsCode: line.hsCode ?? '', productVatRate: line.taxRate, expectedG03Class: deviceGroupByLine[index] })), lineAcknowledgements: sentLines, receipt: current.attrs },
          false,
        );
      }
    } catch (err) {
      try {
        await this.command('CancelReceipt');
        const afterCancel = await this.readCurrentReceiptInfo();
        if (attr(afterCancel.attrs, 'OptionIsReceiptOpened') !== '0') {
          throw new Error('The G03 did not confirm that the receipt is closed after cancellation.');
        }
      }
      catch (cancelError) { throw new FiscalUncertainError('Tremol G03 did not confirm cancellation after a line or totals error. Check the device before retrying.', cancelError); }
      throw err;
    }

    // A lost close reply stays UNCERTAIN. The supplied EJ JSON command returns a length header and requires a
    // subsequent data read, so this HTTP adapter does not claim an automatic found/not-found result.
    const closed = await this.command('CloseReceipt');
    const signedAt = await this.command('ReadDateTime').then((answer) => attr(answer.attrs, 'DateTime') ?? '').catch(() => '');
    return this.g03Signature(closed.attrs, traderInvNum, signedAt);
  }

  /** The vendor protocol exposes electronic-journal sessions, not a direct status result usable by this HTTP client. */
  async lookupG03Transaction(traderSystemInvoiceNo: string): Promise<TremolG03Lookup> {
    throw new FiscalUncertainError(`Tremol G03 does not provide a documented direct status result for ${traderSystemInvoiceNo}. Check the electronic journal and reconcile before any resend.`);
  }

  async runG03Report(type: 'X' | 'Z') {
    return withTremolSequenceLock(this.sequenceKey(), async () => {
      await this.ensureDeviceSettings();
      // Kenya protocol has no PrintXReport command; ReadEODAmounts is its non-resetting totals query.
      return this.command(type === 'X' ? 'ReadEODAmounts' : 'DailyReport');
    });
  }

  private vatClass(code: string): VatClass {
    if (!'ABCDE'.includes(code)) throw new IntegrationError(`KRA tax code "${code}" is not supported by the Tremol adapter`, undefined, undefined, false);
    const configured = this.cfg.vatClassByTaxCode?.[code as TaxCode];
    if (!configured || !/^[1-5]$/.test(configured)) throw new IntegrationError(`Configure the Tremol VAT class for KRA tax code ${code} (in the unit's VAT settings) before sending receipts`, undefined, undefined, false);
    return configured;
  }

  /** Check configured product PLUs and VAT groups before opening a fiscal receipt. */
  private async preflight(sale: EtimsSale) {
    if (!sale.itemList.length) throw new IntegrationError('Tremol cannot sign an empty receipt', undefined, undefined, false);
    const lines = sale.itemList.map((line) => {
      const plu = String(line.plu ?? '').trim();
      if (!/^\d{1,5}$/.test(plu)) throw new IntegrationError(`Product "${line.itemNm}" needs its 1–5 digit Tremol PLU before it can be sold`, undefined, undefined, false);
      if (!Number.isFinite(line.qty) || line.qty <= 0 || !Number.isFinite(line.prc) || line.prc < 0 || !Number.isFinite(line.dcAmt) || line.dcAmt < 0) {
        throw new IntegrationError(`Product "${line.itemNm}" has an invalid quantity, price, or discount`, undefined, undefined, false);
      }
      return { line, plu: String(Number(plu)).padStart(5, '0'), vatClass: this.vatClass(line.taxTyCd) };
    });
    const status = (await this.readStatusWithReconnect()).attrs;
    const faults = BLOCKING_STATUS.filter((name) => attr(status, name) === '1');
    if (faults.length) throw new IntegrationError(`Tremol is connected but not ready: ${faults.join(', ')}`, 409, status, false);
    const current = await this.readCurrentReceiptInfo();
    if (attr(current.attrs, 'OptionIsReceiptOpened') === '1') throw new IntegrationError('The Tremol device already has an open receipt. Close or cancel it on the device before sending another sale.', 409, current.attrs, false);

    const rates = (await this.readVatRates()).attrs;
    const plUs = new Map<string, TremolAnswer>();
    for (const { plu } of lines) if (!plUs.has(plu)) plUs.set(plu, await this.readPlu(plu));
    for (const { line, plu, vatClass } of lines) {
      const item = plUs.get(plu)!.attrs;
      if (String(Number(attr(item, 'PLUNum'))) !== String(Number(plu))) throw new IntegrationError(`Tremol did not return the configured PLU ${Number(plu)}`, 422, item, false);
      const actualClass = attr(item, 'OptionVATClass');
      if (actualClass !== vatClass) throw new IntegrationError(`PLU ${Number(plu)} (${line.itemNm}) uses Tremol VAT class ${actualClass ?? 'unknown'}, but KRA tax code ${line.taxTyCd} is configured for class ${vatClass}`, 422, item, false);
      const taxClassName: Record<VatClass, string> = { '1': 'A', '2': 'E', '3': 'J', '4': 'K', '5': 'M' };
      const deviceRate = numberValue(attr(rates, `VATrate${taxClassName[vatClass]}`));
      const expectedRate = TAX_RATE[line.taxTyCd as TaxCode];
      if (!Number.isFinite(deviceRate) || expectedRate === undefined || Math.abs(deviceRate - expectedRate) > 0.001) {
        throw new IntegrationError(`Tremol VAT rate for class ${taxClassName[vatClass]} (${Number.isFinite(deviceRate) ? `${deviceRate}%` : 'unavailable'}) does not match KRA tax code ${line.taxTyCd} (${expectedRate ?? 'unknown'}%)`, 422, rates, false);
      }
    }

    let paymentSlot: number | undefined;
    if (sale.pmtTyCd !== '01') {
      const requirement = PAYMENTS[sale.pmtTyCd];
      if (!requirement) throw new IntegrationError(`Tremol payment type ${sale.pmtTyCd} is not supported`, undefined, undefined, false);
      const payments = (await this.readPayments()).attrs;
      const candidates = [0, 1, 2, 3].filter((slot) => {
        const label = attr(payments, `NamePaym${slot}`)?.toLowerCase() ?? '';
        return requirement.terms.some((term) => label.includes(term));
      });
      if (candidates.length !== 1) throw new IntegrationError(`Set exactly one Tremol payment label to match ${requirement.key}, then retry`, 422, payments, false);
      paymentSlot = candidates[0];
    }
    return { lines, paymentSlot };
  }

  async issueReceipt(sale: EtimsSale): Promise<EtrSignature> {
    return withTremolSequenceLock(this.sequenceKey(), () => this.issueReceiptExclusive(sale));
  }

  private async issueReceiptExclusive(sale: EtimsSale): Promise<EtrSignature> {
    if (sale.rcptTyCd !== 'S') throw new FiscalUnsupportedError('Credit notes/refund receipts (the supplied SDK requires the original Tremol receipt number)', 'Tremol ZFP Lab Server');
    if (this.cfg.requireOperatorPassword && !this.cfg.operatorPass) throw new IntegrationError('Set the Tremol operator password supplied for this device before signing receipts', undefined, undefined, false);
    const prepared = await this.preflight(sale);
    const operatorNum = this.cfg.operatorNum || '1';
    const operatorPass = this.cfg.operatorPass || (this.cfg.requireOperatorPassword ? '' : '0');
    await this.command('OpenReceipt', { OperNum: operatorNum, OperPass: operatorPass, OptionReceiptFormat: 1, OptionFiscalRcpPrintType: 0 });
    let receiptCancelled = false;
    try {
      for (const { line, plu } of prepared.lines) {
        const discountRate = line.splyAmt > 0 ? -(line.dcAmt / line.splyAmt) * 100 : 0;
        await this.command('SellPLUFromFD_DB', {
          OptionSign: '+', PLUNum: plu, Price: money(line.prc), Quantity: decimal(line.qty),
          ...(line.dcAmt ? { DiscAddP: decimal(discountRate, 5) } : {}),
        });
      }
      const info = await this.readCurrentReceiptInfo();
      const expected = money(sale.totAmt);
      const classes = ['A', 'E', 'J', 'K', 'M'];
      const actual = money(classes.reduce((sum, c) => sum + (numberValue(attr(info.attrs, `SubtotalAmountVATG${c}`)) || 0), 0));
      if (actual !== expected) {
        await this.command('CancelReceipt');
        receiptCancelled = true;
        throw new IntegrationError(`Tremol receipt total ${actual} does not match POS total ${expected}; the open receipt was cancelled`, 422, info.attrs, false);
      }
    } catch (err) {
      if (receiptCancelled) throw err;
      try { await this.command('CancelReceipt'); }
      catch (cancelError) { throw new FiscalUncertainError('Tremol could not confirm cancellation of the open receipt after a line error; check the device before retrying', cancelError); }
      throw err;
    }

    let close: TremolAnswer;
    try {
      if (sale.pmtTyCd === '01') close = await this.command('CashPayCloseReceipt');
      else {
        await this.command('Payment', { OptionPaymentType: prepared.paymentSlot!, OptionChange: 1, Amount: money(sale.totAmt) });
        close = await this.command('CloseReceipt');
      }
    } catch (err) {
      // A lost reply while paying/closing may mean the receipt was already finalized.
      if (err instanceof IntegrationError && !err.retryable) {
        try { await this.command('CancelReceipt'); }
        catch (cancelError) { throw new FiscalUncertainError('Tremol refused payment/close and its open receipt could not be cancelled; check the device before retrying', cancelError); }
        throw err;
      }
      throw new FiscalUncertainError('Tremol payment/close did not return a definitive result; check the device journal before retrying', err);
    }

    const signatureConfig: EtrConfig = {
      connection: 'http', cuSerial: this.cfg.cuSerial,
      fieldInvoice: this.cfg.fieldInvoice, fieldSerial: this.cfg.fieldSerial, fieldQr: this.cfg.fieldQr, fieldDate: this.cfg.fieldDate,
    };
    try { return readEtrSignature(close.attrs, signatureConfig); }
    catch {
      const last = (await this.readLastReceiptNum().catch(() => ({ attrs: {} }))).attrs;
      throw new FiscalUncertainError(
        `Tremol closed the local fiscal receipt, but the SDK answer did not include a KRA CU invoice number/signature. The receipt counter is ${attr(last, 'TotalFiscalRcpCounter') ?? 'unavailable'}; reconcile the device journal before retrying.`,
        { close: close.attrs, lastReceipt: last },
      );
    }
  }
}

export class TremolGateway implements EtimsGateway {
  private client: TremolZfpClient;
  constructor(private cfg: TremolConfig) { this.client = new TremolZfpClient(cfg); }

  async initialize() {
    const device = await this.client.initialize();
    return { cuSerial: device.serial };
  }
  async testConnection(): Promise<string> {
    const device = await this.client.initialize();
    return `Tremol ZFP Lab Server is connected${device.model ? ` (${device.model})` : ''}${device.serial ? ` · CU ${device.serial}` : ''}`;
  }
  async findDevice() { return this.client.findDevice(); }
  async saveItem(_item: EtimsItem) { /* ZFP SDK sells its own programmed PLUs; Afey never changes the fiscal unit's catalogue. */ }
  async saveSale(sale: EtimsSale): Promise<EtrSignature> {
    return this.client.issueReceipt(sale);
  }
}
