/**
 * The fiscal adapter for a configured device: wraps the existing OSCU / VSCU client, the ETR program gateway and
 * the simulators in the manufacturer-neutral FiscalAdapter shape, with each one's real capabilities.
 */
import fs from 'node:fs';
import { IntegrationConfig } from '../../models/index.js';
import { EtimsClient, MockEtimsGateway, type EtimsGateway, type EtimsSale } from '../../integrations/etims/client.js';
import { EtrGateway, type EtrConfig } from '../../integrations/etims/etr.js';
import { TremolGateway, type TremolConfig } from '../../integrations/etims/tremol.js';
import {
  FiscalUnsupportedError, type DeviceInfo, type DeviceStatus, type FiscalAdapter, type FiscalCapabilities, type FiscalKind, type FiscalSignature, type StatusAnswer,
} from '../../integrations/fiscal/adapter.js';
import { openSecrets } from '../integrations/configs.js';
import { DigitaxClient } from '../../integrations/digitax/client.js';

type Cfg = InstanceType<typeof IntegrationConfig>;

export function fiscalKind(cfg: { provider: string; settings?: any }): FiscalKind {
  if (cfg.provider === 'mock') return 'mock';
  if (cfg.provider === 'vscu') return 'vscu';
  if (cfg.provider === 'digitax') return 'digitax';
  if (cfg.provider === 'etr') {
    const c = cfg.settings?.connection;
    return c === 'folder' ? 'etr_folder' : c === 'simulator' ? 'etr_simulator' : ['tremol', 'tremol_g03'].includes(c) ? 'etr_tremol' : cfg.settings?.protocol === 'imaster_v2' ? 'etr_imaster_v2' : 'etr_http';
  }
  return 'oscu';
}

export const KIND_LABEL: Record<FiscalKind, string> = {
  oscu: 'KRA eTIMS OSCU (online)', vscu: 'KRA eTIMS VSCU (shop network)', digitax: 'DigiTax Kenya eTIMS OSCU', etr_http: 'ETR device: maker\'s program (web address)', etr_imaster_v2: 'ETR device: Maulex iMaster Print Server (V2)', etr_folder: 'ETR device: maker\'s program (folders)', etr_tremol: 'ETR device: Tremol (ZFP Lab Server)', etr_simulator: 'ETR simulator', mock: 'eTIMS simulator',
};

const NONE: FiscalCapabilities = { submitInvoice: false, submitCreditNote: false, submitDebitNote: false, cancelTransaction: false, transactionStatus: false, lastFiscalReceipt: false, deviceInfo: true, initialize: false, itemRegistration: false, safeResend: false, localOnly: false };

/**
 * What each kind supports. Debit notes and cancellation are not offered: Afey POS has no debit note document and
 * neither eTIMS sales API nor the ETR programs we support document a cancel; a sale is reversed with a credit note.
 */
export function fiscalCapabilities(cfg: { provider: string; settings?: any }): FiscalCapabilities {
  const k = fiscalKind(cfg);
  const sells = { submitInvoice: true, submitCreditNote: true };
  switch (k) {
    // KRA refuses a second invoice with the same invoice number, and Afey POS always resends the same number.
    case 'oscu': return { ...NONE, ...sells, initialize: true, itemRegistration: true, safeResend: true };
    case 'digitax': return { ...NONE, ...sells, transactionStatus: true, itemRegistration: true };
    case 'vscu': return { ...NONE, ...sells, initialize: true, itemRegistration: true, safeResend: true, localOnly: true };
    // Status query only where the installer set the program's documented status address.
    case 'etr_http':
    case 'etr_imaster_v2': return { ...NONE, ...sells, initialize: true, transactionStatus: Boolean(cfg.settings?.statusPath), localOnly: true };
    // The invoice file is written once; the answer file is the status.
    case 'etr_folder': return { ...NONE, ...sells, initialize: true, transactionStatus: true, safeResend: true, localOnly: true };
    // The supplied SDK has no invoice lookup and the last-receipt counter cannot identify an Afey invoice.
    // It also documents refunds against the original device receipt number, which Afey does not have.
    case 'etr_tremol': return { ...NONE, submitInvoice: true, initialize: true, localOnly: true };
    case 'etr_simulator': return { ...NONE, ...sells, initialize: true, transactionStatus: true, safeResend: true };
    case 'mock': return { ...NONE, ...sells, initialize: true, itemRegistration: true, transactionStatus: true, lastFiscalReceipt: true, safeResend: true };
  }
}

class DigitaxEtimsGateway implements EtimsGateway {
  private client: DigitaxClient;
  constructor(cfg: Cfg) { this.client = new DigitaxClient(String(openSecrets(cfg).apiKey ?? '')); }
  async initialize(): Promise<never> { throw new FiscalUnsupportedError('KRA device initialization', 'DigiTax OSCU'); }
  async testConnection() {
    const info = await this.client.getEtimsInfo();
    if (!info?.business_id || !info?.tax_pin) throw new Error('DigiTax returned no business_id or tax_pin');
    return 'DigiTax API authenticated for ' + String(info.tax_pin) + ' (' + String(info.branch_office_name ?? 'branch') + ')';
  }
  async saveItem() { throw new FiscalUnsupportedError('Generic KRA item registration', 'DigiTax OSCU'); }
  async saveSale(_sale: EtimsSale): Promise<never> { throw new FiscalUnsupportedError('Generic immediate-signature sale submission', 'DigiTax OSCU'); }
}

export function etimsGateway(cfg: Cfg): EtimsGateway {
  if (cfg.provider === 'mock') return new MockEtimsGateway(String(cfg._id));
  const s = cfg.settings ?? {};
  if (cfg.provider === 'digitax') return new DigitaxEtimsGateway(cfg);
  if (cfg.provider === 'etr' && ['tremol', 'tremol_g03'].includes(s.connection)) {
    // Tremol G03 through ZFP Lab Server. The ETR Connect profile additionally configures the physical serial/TCP link.
    const etrConnect = s.connection === 'tremol_g03';
    const tremol: TremolConfig = {
      url: s.url, operatorNum: s.operatorNum, operatorPass: etrConnect ? openSecrets(cfg).operatorPass : openSecrets(cfg).operatorPass ?? s.operatorPass, requireOperatorPassword: etrConnect,
      ...(etrConnect ? { linkMode: s.deviceLink, comPort: s.comPort, baudRate: Number(s.baudRate) || undefined, deviceIp: s.deviceIp, devicePort: Number(s.devicePort) || 34952, devicePassword: openSecrets(cfg).devicePassword } : {}), cuSerial: s.cuSerial,
      timeoutSeconds: Number(s.timeoutSeconds) || undefined,
      vatClassByTaxCode: Object.fromEntries(['A', 'B', 'C', 'D', 'E'].flatMap((code) => s[`vatClass${code}`] ? [[code, String(s[`vatClass${code}`])]] : [])) as TremolConfig['vatClassByTaxCode'],
      fieldInvoice: s.fieldInvoice, fieldSerial: s.fieldSerial, fieldQr: s.fieldQr, fieldDate: s.fieldDate,
    };
    return new TremolGateway(tremol);
  }
  if (cfg.provider === 'etr') {
    // An ETR device on this computer, through the program that comes with it.
    const etr: EtrConfig = {
      connection: s.connection === 'folder' || s.connection === 'simulator' ? s.connection : 'http', profile: s.protocol === 'imaster_v2' ? 'imaster_v2' : 'generic', url: s.url, invoicePath: s.invoicePath, inbox: s.inbox, outbox: s.outbox,
      cuSerial: s.cuSerial, timeoutSeconds: Number(s.timeoutSeconds) || undefined, fieldInvoice: s.fieldInvoice, fieldSerial: s.fieldSerial, fieldQr: s.fieldQr, fieldDate: s.fieldDate,
      statusPath: s.statusPath || undefined, authHeader: openSecrets(cfg).authHeader,
    };
    return new EtrGateway(etr, { name: s.registeredName, pin: s.tin });
  }
  return new EtimsClient({
    mode: cfg.provider === 'vscu' ? 'vscu' : 'oscu', environment: cfg.environment as 'sandbox' | 'production',
    tin: String(s.tin ?? ''), bhfId: String(s.bhfId ?? '00'), dvcSrlNo: s.dvcSrlNo, sdcId: s.sdcId, mrcNo: s.mrcNo,
    baseUrl: s.baseUrl, cmcKey: openSecrets(cfg).cmcKey, vscuApiVersion: s.vscuApiVersion,
  });
}

async function reachable(url: string, ms = 3000) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
    return { ok: true, message: `answers (HTTP ${r.status})` };
  } catch (err: any) {
    return { ok: false, message: err?.cause?.code ?? err?.message ?? 'no answer' };
  }
}

class ConfiguredAdapter implements FiscalAdapter {
  readonly kind: FiscalKind;
  private gw: EtimsGateway;
  constructor(private cfg: Cfg) {
    this.kind = fiscalKind(cfg);
    this.gw = etimsGateway(cfg);
  }

  getCapabilities() {
    return fiscalCapabilities(this.cfg);
  }
  async connect() {}
  async disconnect() {}

  validateConfiguration() {
    const s = this.cfg.settings ?? {};
    const problems: string[] = [];
    if (this.kind !== 'mock' && !/^(?:A|P)\d{9}[A-Z]$/.test(String(s.tin ?? '').trim().toUpperCase())) problems.push('Enter an 11-character KRA PIN: A for an individual or P for a business, followed by 9 digits and a final letter.');
    if (this.kind !== 'mock' && this.kind !== 'digitax' && !/^\d{2}$/.test(String(s.bhfId ?? ''))) problems.push('KRA branch id must be two digits ("00" for head office)');
    if (this.kind === 'digitax' && !openSecrets(this.cfg).apiKey) problems.push('DigiTax X-API-Key is missing');
    if (this.kind === 'digitax' && !s.digitaxBusinessId) problems.push('Test the connection to retrieve DigiTax business and branch details');
    if ((this.kind === 'mock' || this.kind === 'etr_simulator') && this.cfg.environment === 'production') problems.push('A simulator cannot be used in production');
    if (this.kind === 'mock' && !s.initializedAt) problems.push('KRA eTIMS simulator is not initialised yet (press Initialise device)');
    if (this.kind === 'oscu' || this.kind === 'vscu') {
      const initialized = this.kind === 'vscu' ? Boolean(s.initializedAt) : Boolean(openSecrets(this.cfg).cmcKey);
      if (!initialized) problems.push('Not initialised with KRA yet (press Initialise)');
      if (this.kind === 'vscu' && !s.baseUrl) problems.push('VSCU address is missing');
    }
    if (['etr_http', 'etr_imaster_v2'].includes(this.kind) && !s.url) problems.push('Address of the ETR program is missing');
    if (this.kind === 'etr_imaster_v2' && !s.invoicePath) problems.push('iMaster invoice endpoint path is not configured; confirm it with the iMaster vendor');
    if (['etr_http', 'etr_imaster_v2'].includes(this.kind) && !s.statusPath) problems.push('No status address for the ETR program: an invoice whose answer is lost goes to reconciliation instead of being checked automatically');
    if (this.kind === 'etr_folder' && (!s.inbox || !s.outbox)) problems.push('Inbox and outbox folders are required');
    if (this.kind === 'etr_tremol' && s.url && !/^https?:\/\/(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|localhost|\[::1\])/.test(String(s.url))) problems.push('The Tremol ZFP Lab Server address must be on this computer or the shop network (e.g. http://127.0.0.1:4444)');
    if (this.kind === 'etr_tremol' && s.connection === 'tremol_g03') {
      if (!['serial', 'tcp'].includes(String(s.deviceLink))) problems.push('Choose the G03 USB/serial or TCP connection mode');
      if (s.deviceLink === 'serial' && !s.comPort) problems.push('Enter the G03 COM port');
      if (s.deviceLink === 'tcp' && (!s.deviceIp || !openSecrets(this.cfg).devicePassword)) problems.push('Enter the G03 IP, TCP port, and protected device password');
      if (!openSecrets(this.cfg).operatorPass) problems.push('Enter the Tremol operator password from the device setup');
    }
    if (this.kind === 'etr_tremol') for (const code of ['A', 'B', 'C', 'D', 'E']) if (s[`vatClass${code}`] && !/^[1-5]$/.test(String(s[`vatClass${code}`]))) problems.push(`Tremol VAT class for KRA tax code ${code} must be 1 to 5`);
    return problems;
  }

  async getDeviceInfo(): Promise<DeviceInfo> {
    const s = this.cfg.settings ?? {};
    return {
      kind: this.kind, label: this.kind === 'etr_tremol' && s.connection === 'tremol_g03' ? 'ETR device: Tremol G03 (ETR Connect)' : KIND_LABEL[this.kind], serial: s.dvcSrlNo ?? s.cuSerial ?? s.sdcId ?? undefined, sdcId: s.sdcId, mrcNo: s.mrcNo, taxpayer: s.digitaxTaxPin ?? s.registeredName ?? s.tin, branch: s.digitaxBranchName ?? s.branchName,
      endpoint: this.kind === 'etr_folder' ? `${s.inbox} → ${s.outbox}` : ['etr_http', 'etr_imaster_v2'].includes(this.kind) ? s.url : this.kind === 'etr_tremol' ? (s.url || 'http://127.0.0.1:4444/') : this.kind === 'vscu' ? s.baseUrl : this.kind === 'oscu' ? (s.baseUrl || (this.cfg.environment === 'production' ? 'KRA eTIMS (production)' : 'KRA eTIMS (sandbox)')) : 'simulator',
    };
  }

  /** Cheap check, used by the health monitor: never sends a fiscal command. */
  async getStatus(): Promise<DeviceStatus> {
    const s = this.cfg.settings ?? {};
    if (!this.cfg.enabled) return { state: 'unknown', message: 'Turned off' };
    switch (this.kind) {
      case 'mock':
      case 'etr_simulator':
        return { state: 'online', message: 'Simulator' };
      case 'etr_folder':
        try {
          for (const d of [s.inbox, s.outbox]) fs.accessSync(String(d), fs.constants.R_OK | fs.constants.W_OK);
          return { state: 'online', message: 'Folders usable' };
        } catch (err: any) {
          return { state: 'offline', message: `Folder not usable (${err?.code ?? err?.message})` };
        }
      case 'etr_http':
      case 'etr_imaster_v2': {
        const r = await reachable(String(s.url ?? ''));
        return r.ok ? { state: 'online', message: `ETR program ${r.message}` } : { state: 'offline', message: `ETR program not reached (${r.message})` };
      }
      case 'etr_tremol': {
        const r = await reachable(String(s.url || 'http://127.0.0.1:4444/'));
        return r.ok ? { state: 'online', message: `Tremol ZFP Lab Server ${r.message}` } : { state: 'offline', message: `Tremol ZFP Lab Server not reached (${r.message})` };
      }
      case 'vscu': {
        if (!s.initializedAt) return { state: 'offline', message: 'Not initialised' };
        try { return { state: 'online', message: await this.gw.testConnection() }; }
        catch (err: any) { return { state: 'offline', message: `VSCU not reached (${String(err?.message ?? err)})` }; }
      }
      case 'digitax':
        try { return { state: 'online', message: await this.gw.testConnection() }; }
        catch (err: any) { return { state: 'offline', message: 'DigiTax not reached (' + String(err?.message ?? err) + ')' }; }
      case 'oscu':
        // KRA's API is not polled: its state comes from the invoices actually sent.
        return openSecrets(this.cfg).cmcKey ? { state: 'unknown', message: 'Judged from the invoices sent' } : { state: 'offline', message: 'Not initialised' };
    }
  }

  /** Asked for by a person: also checks that KRA's address answers at all (a plain web request, no fiscal call). */
  async testConnection(): Promise<DeviceStatus> {
    if (this.kind === 'etr_tremol') {
      try { return { state: 'online', message: await (this.gw as TremolGateway).testConnection() }; }
      catch (err: any) { return { state: 'offline', message: String(err?.message ?? err) }; }
    }
    if (this.kind === 'digitax') {
      try { return { state: 'online', message: await this.gw.testConnection() }; }
      catch (err: any) { return { state: 'offline', message: String(err?.message ?? err) }; }
    }
    if (this.kind === 'vscu') {
      try { return { state: 'online', message: await this.gw.testConnection() }; }
      catch (err: any) { return { state: 'offline', message: String(err?.message ?? err) }; }
    }
    if (this.kind !== 'oscu') return this.getStatus();
    if (!openSecrets(this.cfg).cmcKey) return { state: 'offline', message: 'Not initialised with KRA yet' };
    const base = (this.gw as EtimsClient).baseUrl;
    const r = await reachable(base, 8000);
    return r.ok ? { state: 'online', message: `KRA eTIMS ${r.message}` } : { state: 'offline', message: `KRA eTIMS not reached (${r.message})` };
  }

  async submitInvoice(sale: EtimsSale): Promise<FiscalSignature> {
    return this.gw.saveSale(sale);
  }
  async submitCreditNote(note: EtimsSale): Promise<FiscalSignature> {
    if (note.rcptTyCd !== 'R') throw new FiscalUnsupportedError('A credit note without receipt type R', this.kind);
    return this.gw.saveSale(note);
  }
  async submitDebitNote(): Promise<FiscalSignature> {
    throw new FiscalUnsupportedError('Debit notes', KIND_LABEL[this.kind]);
  }
  async getTransactionStatus(sale: EtimsSale): Promise<StatusAnswer> {
    if (!this.getCapabilities().transactionStatus || !this.gw.findSale) throw new FiscalUnsupportedError('Asking for an invoice\'s status', KIND_LABEL[this.kind]);
    const sig = await this.gw.findSale(sale);
    return sig ? { found: true, signature: sig } : { found: false };
  }
  async getLastFiscalReceipt(): Promise<FiscalSignature | null> {
    if (this.kind !== 'mock') throw new FiscalUnsupportedError('Reading the last fiscal receipt', KIND_LABEL[this.kind]);
    return (this.gw as MockEtimsGateway).getLastReceipt();
  }
  async cancelTransaction(): Promise<void> {
    throw new FiscalUnsupportedError('Cancelling an invoice (issue a credit note instead)', KIND_LABEL[this.kind]);
  }
}

export function fiscalAdapter(cfg: Cfg): FiscalAdapter {
  return new ConfiguredAdapter(cfg);
}
