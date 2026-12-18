/**
 * Tremol fiscal units through Tremol ZFP Lab Server's Direct API.
 *
 * This follows the bundled DirectAPI SDK signatures: OpenReceipt, SellPLUFromFD_DB,
 * Payment / CashPayCloseReceipt, and CloseReceipt. PLUs and VAT rates live in the
 * device; Afey POS reads them before opening a receipt and never programs the unit.
 */
import { IntegrationError } from '../http.js';
import { classifyTransportError, FiscalDisconnectedError, FiscalUncertainError, FiscalUnsupportedError } from '../fiscal/adapter.js';
import { readEtrSignature, type EtrConfig, type EtrInvoice, type EtrSignature } from './etr.js';
import type { EtimsGateway, EtimsItem, EtimsSale } from './client.js';

type TaxCode = 'A' | 'B' | 'C' | 'D' | 'E';
type VatClass = '1' | '2' | '3' | '4' | '5';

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
  cuSerial?: string;
  timeoutSeconds?: number;
  /** KRA tax type to the unit's configured Tremol VAT class. These must be read from the unit's setup. */
  vatClassByTaxCode?: Partial<Record<TaxCode, VatClass>>;
  fieldInvoice?: string;
  fieldSerial?: string;
  fieldQr?: string;
  fieldDate?: string;
  deviceType?: 'G03_TYPE_B' | 'G03_TYPE_C';
  /** The server callback is used to durably record recovery before a new invoice is opened. */
  onRecovery?: (event: { step: string; response?: unknown }) => Promise<void>;
  paymentMapping?: Partial<Record<string, number>>;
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
export function mapTremolG03Error(rawCode: unknown, detail = ''): TremolG03ErrorInfo {
  const raw = String(rawCode ?? '').trim();
  const token = `${raw} ${detail}`.toUpperCase();
  const compact = raw.toUpperCase().replace(/\s/g, '');
  const numeric = typeof rawCode === 'number'
    ? rawCode
    : /^0X[\da-f]+$/i.test(compact)
      ? Number.parseInt(compact.slice(2), 16)
      : /^[\da-f]{2}$/i.test(compact) && /[a-f]/i.test(compact)
        ? Number.parseInt(compact, 16)
        : /^\d+$/.test(compact) ? Number(compact) : Number.NaN;

  if (/ERR_OPEN_RECEIPT|OPEN_RECEIPT/.test(token) || numeric === 3) return {
    code: 'ERR_OPEN_RECEIPT', domainCode: 'RECOVERABLE_OPEN_RECEIPT', rawCode: raw, userMessage: 'The Tremol G03 has an unfinished receipt. Afey POS will cancel it and retry once.', retryable: true,
  };
  if (/ERR_Z_REPORT_REQUIRED|Z_REPORT_REQUIRED/.test(token) || numeric === 10) return {
    code: 'ERR_Z_REPORT_REQUIRED', domainCode: 'BLOCKED_Z_REPORT_REQUIRED', rawCode: raw, userMessage: 'A manager must run the daily Z report on the Tremol G03 before more invoices can be signed.', retryable: false,
  };
  if (/ERR_INVALID_BUYER_PIN|INVALID_BUYER_PIN/.test(token) || numeric === 18 || compact === '12') return {
    code: 'ERR_INVALID_BUYER_PIN', domainCode: 'REJECTED_INVALID_PIN', rawCode: raw, userMessage: 'The buyer KRA PIN was rejected. Check the PIN and correct the customer details before retrying.', retryable: false,
  };
  if (/ERR_ORIGINAL_INV_NOT_FOUND|ORIGINAL_INV_NOT_FOUND/.test(token) || numeric === 21 || compact === '15') return {
    code: 'ERR_ORIGINAL_INV_NOT_FOUND', domainCode: 'REJECTED_INVALID_ORIGINAL_INVOICE', rawCode: raw, userMessage: 'The original CU invoice was not found. Check the invoice number before issuing this credit note.', retryable: false,
  };
  if (/ERR_PAPER_OUT|PAPER_OUT/.test(token) || numeric === 4) return {
    code: 'ERR_PAPER_OUT', domainCode: 'DEVICE_PAPER_OUT', rawCode: raw, userMessage: 'The Tremol G03 is out of paper. Load paper, then retry the invoice.', retryable: true,
  };
  if (/ERR_FISCAL_MEMORY_FULL|FISCAL_MEMORY_FULL/.test(token)) return {
    code: 'ERR_FISCAL_MEMORY_FULL', domainCode: 'DEVICE_MEMORY_FULL', rawCode: raw, userMessage: 'The Tremol G03 fiscal memory is full. Complete the required KRA sync or contact device support.', retryable: false,
  };
  if (/ERR_OFFLINE_BUFFER_FULL|OFFLINE_BUFFER_FULL/.test(token) || numeric === 15 || compact === '0F') return {
    code: 'ERR_OFFLINE_BUFFER_FULL', domainCode: 'DEVICE_MEMORY_FULL', rawCode: raw, userMessage: 'The Tremol G03 offline buffer is full. Complete the required KRA sync or contact device support.', retryable: false,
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
  model?: string;
  firmwareVersion?: string;
  deviceDateTime?: string;
  clockDriftSeconds?: number;
  clockWarning: boolean;
  statusFlags: { isOnline: boolean | null; paperOk: boolean | null; zReportRequired: boolean | null; openReceipt: boolean | null };
}

export type TremolG03Lookup = { found: true; signature: EtrSignature } | { found: false };

const G03_PAYMENT: Record<string, number> = { cash: 0, card: 1, cheque: 2, credit: 3, mobile_money: 4, mpesa: 4 };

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
  for (const match of raw.matchAll(/<(?:Res|Result)\b([^>]*)\/?\s*>/gi)) {
    const childAttrs: Record<string, string> = {};
    for (const attr of match[1]!.matchAll(/([\w:.-]+)\s*=\s*(["'])(.*?)\2/g)) childAttrs[attr[1]!.toLowerCase()] = decodeXml(attr[3]!);
    if (childAttrs.name && childAttrs.value !== undefined) attrs[childAttrs.name] = childAttrs.value;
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
function numberValue(v: string | undefined) {
  if (v == null) return NaN;
  const n = Number(v.replace(/%/g, '').replace(',', '.').trim());
  return Number.isFinite(n) ? n : NaN;
}

const TAX_RATE: Record<TaxCode, number> = { A: 0, B: 16, C: 0, D: 0, E: 8 };
const BLOCKING_STATUS = [
  'FM_Read_only', 'Power_down_in_opened_fiscal_receipt', 'Printer_not_ready_overheat', 'DateTime_not_set',
  'DateTime_wrong', 'RAM_reset', 'Hardware_clock_error', 'Printer_not_ready_no_paper', 'Reports_registers_Overflow',
  'FM_error', 'FM_full', 'SD_card_full', 'No_FM_module',
];
const PAYMENTS: Record<string, { key: string; terms: string[] }> = {
  '02': { key: 'credit', terms: ['credit', 'account'] },
  '04': { key: 'bank', terms: ['bank', 'transfer'] },
  '05': { key: 'card', terms: ['card', 'visa', 'master', 'debit'] },
  '06': { key: 'mobile money', terms: ['mobile', 'mpesa', 'm-pesa'] },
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
      ? { tcp: 1, ip: this.cfg.deviceIp ?? '', port: this.cfg.devicePort ?? 34952, password: this.cfg.devicePassword ?? '' }
      : { tcp: 0, com: this.cfg.comPort ?? '', baud: this.cfg.baudRate ?? 115200 };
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
      const mapped = mapTremolG03Error(rawCode, rawWhy);
      if (mapped.code !== 'ERR_DEVICE_ERROR') {
        if (mapped.code === 'ERR_PAPER_OUT') {
          const error = new FiscalDisconnectedError(mapped.userMessage, { code: mapped.domainCode, deviceCode: mapped.code, rawCode: mapped.rawCode, response: details });
          (error as any).fiscalCode = mapped.code;
          throw error;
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
      await this.command('finddevice');
      const serialAnswer = await this.command('ReadSerialNumbers');
      const versionAnswer = await this.command('ReadVersion');
      const dateAnswer = await this.command('ReadDateTime');
      const statusAnswer = await this.command('ReadStatus');
      const cuSerialNumber = attr(serialAnswer.attrs, 'cuSerialNumber') ?? attr(serialAnswer.attrs, 'SerialNumber') ?? this.cfg.cuSerial ?? '';
      const deviceDateTime = attr(dateAnswer.attrs, 'deviceDateTime') ?? attr(dateAnswer.attrs, 'dateTime') ?? attr(dateAnswer.attrs, 'DateTime');
      const parsedDeviceDate = deviceDateTime ? Date.parse(deviceDateTime) : Number.NaN;
      const clockDriftSeconds = Number.isFinite(parsedDeviceDate) ? Math.round((parsedDeviceDate - Date.now()) / 1000) : undefined;
      return {
        cuSerialNumber,
        fiscalMemoryNumber: attr(serialAnswer.attrs, 'fiscalMemoryNumber') ?? attr(serialAnswer.attrs, 'FMNumber'),
        model: attr(versionAnswer.attrs, 'model') ?? attr(versionAnswer.attrs, 'Model'),
        firmwareVersion: attr(versionAnswer.attrs, 'firmwareVersion') ?? attr(versionAnswer.attrs, 'firmware') ?? attr(versionAnswer.attrs, 'Version'),
        deviceDateTime,
        clockDriftSeconds,
        clockWarning: clockDriftSeconds === undefined || Math.abs(clockDriftSeconds) > 300,
        statusFlags: this.g03StatusFlags(statusAnswer.attrs),
      };
    });
  }

  private g03StatusFlags(attrs: Record<string, string>): TremolG03Health['statusFlags'] {
    const bool = (...keys: string[]): boolean | null => {
      const value = keys.map((key) => attr(attrs, key)).find((v) => v !== undefined);
      if (value === undefined) return null;
      if (/^(true|1|yes|ok|online)$/i.test(value.trim())) return true;
      if (/^(false|0|no|error|offline)$/i.test(value.trim())) return false;
      return null;
    };
    return {
      isOnline: bool('isOnline'),
      paperOk: bool('paperOk'),
      zReportRequired: bool('zReportRequired'),
      openReceipt: bool('openReceipt'),
    };
  }

  private async g03Status() {
    await this.ensureDeviceSettings();
    const answer = await this.command('ReadStatus');
    const flags = this.g03StatusFlags(answer.attrs);
    if (flags.isOnline === null || flags.paperOk === null || flags.zReportRequired === null || flags.openReceipt === null) {
      throw new IntegrationError('Tremol G03 ReadStatus did not include all required online, paper, Z-report, and open-receipt flags. No invoice was opened.', 502, { flags }, false);
    }
    if (!flags.isOnline) throw new FiscalDisconnectedError('The Tremol G03 is offline.', { code: 'DEVICE_OFFLINE' });
    if (!flags.paperOk) {
      const error = new FiscalDisconnectedError('The Tremol G03 is out of paper. Load paper, then retry.', { code: 'DEVICE_PAPER_OUT', deviceCode: 'ERR_PAPER_OUT', retryable: true });
      (error as any).fiscalCode = 'ERR_PAPER_OUT';
      throw error;
    }
    if (flags.zReportRequired) throw new TremolG03CommandError(mapTremolG03Error('ERR_Z_REPORT_REQUIRED'));
    return flags;
  }

  private async recordRecovery(step: string, response?: unknown) {
    if (this.cfg.onRecovery) await this.cfg.onRecovery({ step, response });
  }

  private async recoverOpenReceipt(step: string) {
    const cancelled = await this.command('CancelReceipt');
    await this.recordRecovery(step, { cancel: cancelled.attrs });
    const after = await this.g03Status();
    if (after.openReceipt) throw new IntegrationError('Tremol G03 still reports an open receipt after CancelReceipt. No new invoice was opened.', 409, { code: 'ERR_OPEN_RECEIPT' }, false);
  }

  private validateG03Invoice(invoice: EtrInvoice) {
    if (invoice.type !== 'sale' && invoice.type !== 'credit_note') throw new FiscalUnsupportedError('TIMS invoice type', 'Tremol G03');
    if (invoice.type === 'credit_note' && !/^[A-Z0-9-]{4,80}$/i.test(String(invoice.relevantInvoiceNumber ?? '').trim())) {
      throw new IntegrationError('A valid original CU invoice number is required for a Tremol G03 credit note.', 422, { code: 'REJECTED_INVALID_ORIGINAL_INVOICE', deviceCode: 'ERR_ORIGINAL_INV_NOT_FOUND' }, false);
    }
    const buyerPin = String(invoice.buyer?.pin ?? '').trim().toUpperCase();
    if (buyerPin && !/^[AP]\d{9}[A-Z]$/.test(buyerPin)) {
      throw new TremolG03CommandError(mapTremolG03Error('ERR_INVALID_BUYER_PIN'));
    }
    if (!invoice.items?.length) throw new IntegrationError('Tremol G03 cannot sign an empty invoice.', 422, undefined, false);
    return buyerPin;
  }

  private async openG03Invoice(invoice: EtrInvoice, buyerPin: string) {
    const params = {
      operator: this.cfg.operatorNum || '1',
      password: this.cfg.operatorPass || '',
      docType: invoice.type === 'credit_note' ? '02' : '01',
      traderSystemInvoiceNo: invoice.invoiceNumber,
      buyerPin,
      buyerName: String(invoice.buyer?.name ?? '').replace(/[^\x20-\x7E]/g, '').slice(0, 80),
      buyerPhone: String(invoice.buyer?.phone ?? '').replace(/[^\x20-\x7E]/g, '').slice(0, 24),
      originalCuInvoiceNo: invoice.type === 'credit_note' ? String(invoice.relevantInvoiceNumber) : '',
    };
    try {
      return await this.command('OpenInvoice', params);
    } catch (err: any) {
      if (!(err instanceof TremolG03CommandError) || err.fiscalCode !== 'ERR_OPEN_RECEIPT') throw err;
      await this.recoverOpenReceipt('open_conflict_cancel_retry');
      return this.command('OpenInvoice', params);
    }
  }

  private g03Signature(attrs: Record<string, string>, traderSystemInvoiceNo: string): EtrSignature {
    const cuInvoiceNo = attr(attrs, 'cuInvoiceNumber') ?? attr(attrs, 'cuInvoiceNo');
    const qrUrl = attr(attrs, 'qrCode') ?? attr(attrs, 'qrUrl') ?? attr(attrs, 'qrCodeUrl');
    if (!cuInvoiceNo || !qrUrl) {
      throw new FiscalUncertainError(`Tremol G03 may have signed ${traderSystemInvoiceNo}, but its reply did not include both the CU invoice number and QR code. Check the device before retrying.`, attrs);
    }
    const cuSerial = attr(attrs, 'cuSerialNumber') ?? attr(attrs, 'cuSerial') ?? this.cfg.cuSerial ?? '';
    const receiptNumber = Number(attr(attrs, 'internalReceiptNumber') ?? attr(attrs, 'fiscalReceiptNumber') ?? 0) || 0;
    return {
      cuInvoiceNo,
      cuSerial,
      qrUrl,
      curRcptNo: receiptNumber,
      totRcptNo: receiptNumber,
      intrlData: attr(attrs, 'fiscalSignature') ?? '',
      rcptSign: attr(attrs, 'fiscalSignature') ?? '',
      sdcDateTime: attr(attrs, 'signedTimestamp') ?? '',
      sdcId: cuSerial,
    };
  }

  /** Signs a Kenya G03 invoice while the TIMS service holds the cross-process device lease. */
  async signG03Invoice(invoice: EtrInvoice): Promise<EtrSignature> {
    return withTremolSequenceLock(this.sequenceKey(), () => this.signG03InvoiceExclusive(invoice));
  }

  private async signG03InvoiceExclusive(invoice: EtrInvoice): Promise<EtrSignature> {
    if (this.cfg.requireOperatorPassword && !this.cfg.operatorPass) throw new IntegrationError('Set the Tremol G03 operator password before signing invoices.', 422, undefined, false);
    const buyerPin = this.validateG03Invoice(invoice);
    const flags = await this.g03Status();
    if (flags.openReceipt) await this.recoverOpenReceipt('preflight_cancel_stale_receipt');
    await this.openG03Invoice(invoice, buyerPin);
    try {
      for (const line of invoice.items) {
        const name = String(line.name ?? '').normalize('NFKD').replace(/[^\x20-\x7E]/g, '').replace(/\s+/g, ' ').trim().slice(0, 36);
        const price = Math.round(Number(line.unitPrice) * 100) / 100;
        const quantity = Number(Number(line.quantity).toFixed(3));
        const discountAmount = Math.round(Number(line.discount ?? 0) * 100) / 100;
        if (!name || !Number.isFinite(price) || price < 0 || !Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(discountAmount) || discountAmount < 0) {
          throw new IntegrationError(`Tremol G03 received an invalid line item (${line.name || 'unnamed item'}).`, 422, undefined, false);
        }
        const vatClass = String(line.taxCode ?? '').toUpperCase();
        if (!'ABCDE'.includes(vatClass) || vatClass.length !== 1) throw new IntegrationError(`Tremol G03 tax class ${vatClass || '(blank)'} is invalid.`, 422, undefined, false);
        const gross = Math.round(price * quantity * 100) / 100;
        const discountPercent = gross > 0 ? Number((discountAmount / gross * 100).toFixed(3)) : 0;
        await this.command('SellPLUwithSpecifiedVAT', {
          name,
          ...(line.hsCode ? { hsCode: String(line.hsCode).replace(/[^\x20-\x7E]/g, '').slice(0, 20) } : {}),
          vatClass,
          price: price.toFixed(2),
          quantity: quantity.toFixed(3),
          discountPercent: discountPercent.toFixed(2),
          discountAmount: discountAmount.toFixed(2),
        });
      }

      const payments = invoice.payments?.length ? invoice.payments : [{ type: invoice.payment, amount: invoice.totals.total }];
      for (const payment of payments) {
        const kind = String(payment.type ?? '').toLowerCase();
        const configured = this.cfg.paymentMapping?.[kind];
        const paymentType = configured ?? G03_PAYMENT[kind];
        const amount = Math.round(Number(payment.amount) * 100) / 100;
        if (paymentType === undefined || !Number.isInteger(paymentType) || paymentType < 0 || paymentType > 4) {
          throw new IntegrationError(`Payment method "${kind || 'unknown'}" is not mapped for the Tremol G03.`, 422, undefined, false);
        }
        if (!Number.isFinite(amount) || amount <= 0) throw new IntegrationError('Tremol G03 payment amount must be greater than zero.', 422, undefined, false);
        await this.command('Payment', { paymentType, amount: amount.toFixed(2) });
      }
    } catch (err) {
      try { await this.command('CancelReceipt'); }
      catch (cancelError) { throw new FiscalUncertainError('Tremol G03 did not confirm cancellation after an invoice line or payment error. Check the device before retrying.', cancelError); }
      throw err;
    }

    // A lost reply or an incomplete signature is UNCERTAIN. The TIMS queue looks up this trader invoice number before a resend.
    const closed = await this.command('CloseReceipt');
    return this.g03Signature(closed.attrs, invoice.invoiceNumber);
  }

  /** Lookup is read-only. A last-receipt mismatch is not proof of absence, so it stays UNCERTAIN. */
  async lookupG03Transaction(traderSystemInvoiceNo: string): Promise<TremolG03Lookup> {
    return withTremolSequenceLock(this.sequenceKey(), async () => {
      let firstError: unknown;
      try {
        const answer = await this.command('ReadInvoiceByTraderNo', { traderSystemInvoiceNo });
        const found = attr(answer.attrs, 'found');
        if (/^(false|0|no)$/i.test(String(found ?? ''))) return { found: false };
        if (/^(true|1|yes)$/i.test(String(found ?? ''))) return { found: true, signature: this.g03Signature(answer.attrs, traderSystemInvoiceNo) };
        const responseInvoice = attr(answer.attrs, 'traderSystemInvoiceNo') ?? attr(answer.attrs, 'posInvoiceNumber');
        if (responseInvoice === traderSystemInvoiceNo) return { found: true, signature: this.g03Signature(answer.attrs, traderSystemInvoiceNo) };
      } catch (err) {
        firstError = err;
      }

      try {
        const last = await this.command('ReadLastReceiptInfo');
        const traderNo = attr(last.attrs, 'traderSystemInvoiceNo') ?? attr(last.attrs, 'posInvoiceNumber');
        if (traderNo === traderSystemInvoiceNo) return { found: true, signature: this.g03Signature(last.attrs, traderSystemInvoiceNo) };
      } catch (err) {
        throw new FiscalUncertainError(`Tremol G03 could not confirm whether ${traderSystemInvoiceNo} was signed. Do not resend until the device journal is checked.`, { lookup: firstError, lastReceipt: err });
      }
      throw new FiscalUncertainError(`Tremol G03 did not return an explicit not-found result for ${traderSystemInvoiceNo}. Do not resend until the device journal is checked.`, { lookup: firstError });
    });
  }

  async runG03Report(type: 'X' | 'Z') {
    return withTremolSequenceLock(this.sequenceKey(), () => this.command(type === 'X' ? 'PrintXReport' : 'PrintZReport'));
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
      if (!Number.isFinite(deviceRate) || Math.abs(deviceRate - TAX_RATE[line.taxTyCd as TaxCode]) > 0.001) {
        throw new IntegrationError(`Tremol VAT rate for class ${taxClassName[vatClass]} (${Number.isFinite(deviceRate) ? `${deviceRate}%` : 'unavailable'}) does not match KRA tax code ${line.taxTyCd} (${TAX_RATE[line.taxTyCd as TaxCode]}%)`, 422, rates, false);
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
