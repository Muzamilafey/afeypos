/**
 * KRA eTIMS client for OSCU (Online Sales Control Unit: KRA's online API) and VSCU (Virtual Sales Control
 * Unit: KRA's signing software installed on the shop network).
 *
 * OSCU calls carry tin, bhfId and cmcKey headers. VSCU calls include the PIN and branch in the JSON body;
 * the local VSCU service keeps its own communication keys. Amounts are decimal shillings; dates use East Africa Time.
 */
import { httpJson, IntegrationError } from '../http.js';
import { classifyTransportError, FiscalDisconnectedError, FiscalDuplicateError, FiscalUncertainError } from '../fiscal/adapter.js';
import { isIP } from 'node:net';

export interface EtimsConfig {
  mode: 'oscu' | 'vscu';
  environment: 'sandbox' | 'production';
  /** Taxpayer KRA PIN, e.g. P051234567X. */
  tin: string;
  /** Branch id registered with KRA: "00" for head office, "01", "02"... for branches. */
  bhfId: string;
  /** Device serial number used at initialisation. */
  dvcSrlNo?: string;
  /** Control-unit identifiers returned by the last successful initialization. */
  sdcId?: string;
  mrcNo?: string;
  /** Communication key from initialisation. */
  cmcKey?: string;
  /** VSCU API generation discovered during initialization; absent means try the KRA spec route first. */
  vscuApiVersion?: 'legacy' | 'v2';
  /** VSCU address (e.g. http://192.168.1.5:8088) or an override for OSCU. */
  baseUrl?: string;
}

export interface EtimsResponse<T = any> {
  resultCd: string;
  resultMsg: string;
  resultDt?: string;
  data?: T;
}

export interface EtimsItem {
  itemCd: string;
  itemClsCd: string;
  itemTyCd: string;
  itemNm: string;
  orgnNatCd: string;
  pkgUnitCd: string;
  qtyUnitCd: string;
  taxTyCd: string;
  bcd?: string | null;
  dftPrc: number;
  isrcAplcbYn: 'Y' | 'N';
  useYn: 'Y' | 'N';
  regrId: string;
  regrNm: string;
  modrId: string;
  modrNm: string;
}

export interface EtimsItemClassOption {
  itemClsCd: string;
  itemClsNm: string;
  itemClsLvl?: number;
  taxTyCd?: string | null;
  useYn?: 'Y' | 'N';
}

export interface EtimsSaleLine {
  itemSeq: number;
  itemCd: string;
  /** Local fiscal-unit article number when an ETR uses a preprogrammed PLU catalogue. */
  plu?: string | null;
  itemClsCd: string;
  itemNm: string;
  bcd?: string | null;
  pkgUnitCd: string;
  pkg: number;
  qtyUnitCd: string;
  qty: number;
  prc: number;
  splyAmt: number;
  dcRt: number;
  dcAmt: number;
  taxTyCd: string;
  taxblAmt: number;
  taxAmt: number;
  totAmt: number;
}

export interface EtimsSale {
  invcNo: number;
  orgInvcNo: number;
  trdInvcNo: string;
  custTin?: string | null;
  custNm?: string | null;
  salesTyCd: 'N';
  rcptTyCd: 'S' | 'R';
  pmtTyCd: string;
  salesSttsCd: '02';
  cfmDt: string;
  salesDt: string;
  rfdDt?: string | null;
  rfdRsnCd?: string | null;
  totItemCnt: number;
  taxblAmtA: number; taxblAmtB: number; taxblAmtC: number; taxblAmtD: number; taxblAmtE: number;
  taxRtA: number; taxRtB: number; taxRtC: number; taxRtD: number; taxRtE: number;
  taxAmtA: number; taxAmtB: number; taxAmtC: number; taxAmtD: number; taxAmtE: number;
  totTaxblAmt: number;
  totTaxAmt: number;
  totAmt: number;
  prchrAcptcYn: 'N';
  remark?: string | null;
  regrId: string; regrNm: string; modrId: string; modrNm: string;
  receipt: { custTin?: string | null; custMblNo?: string | null; rptNo: number; trdeNm?: string; adrs?: string; topMsg?: string; btmMsg?: string; prchrAcptcYn: 'N' };
  itemList: EtimsSaleLine[];
}

export interface EtimsSignature {
  curRcptNo: number;
  totRcptNo: number;
  intrlData: string;
  rcptSign: string;
  sdcDateTime: string;
  sdcId?: string;
  mrcNo?: string;
}

export interface EtimsGateway {
  initialize(): Promise<{ sdcId?: string; cuSerial?: string; mrcNo?: string; cmcKey?: string; bhfNm?: string; taxprNm?: string; vscuApiVersion?: 'legacy' | 'v2'; lastInvcNo?: number; lastSaleInvcNo?: number; lastSaleRcptNo?: number }>;
  testConnection(): Promise<string>;
  saveItem(item: EtimsItem): Promise<void>;
  saveSale(sale: EtimsSale): Promise<EtimsSignature>;
  selectItemClasses?(lastReqDt: string): Promise<{ resultDt: string; itemClsList: EtimsItemClassOption[] }>;
  /**
   * Whether this invoice is already recorded (null: not recorded, safe to send). Only where the device or service
   * documents such a query; otherwise absent.
   */
  findSale?(sale: EtimsSale): Promise<EtimsSignature | null>;
}

const OK = '000';

/** Reject VSCU endpoints outside the configured shop network before any taxpayer data is sent. */
export function assertVscuAddress(value: string) {
  let endpoint: URL;
  try { endpoint = new URL(value); }
  catch { throw new IntegrationError('Enter a valid VSCU HTTP or HTTPS address', undefined, undefined, false); }
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new IntegrationError('VSCU address must be an HTTP or HTTPS URL without credentials, query, or fragment', undefined, undefined, false);
  }
  if (!isLocalVscuHost(endpoint.hostname)) {
    throw new IntegrationError('VSCU address must point to the shop network (a private IP, localhost, or a local host name)', undefined, undefined, false);
  }
  return `${endpoint.origin}${endpoint.pathname.replace(/\/$/, '')}`;
}

export class EtimsClient implements EtimsGateway {
  private vscuApiVersion: 'legacy' | 'v2' | undefined;

  constructor(private cfg: EtimsConfig) { this.vscuApiVersion = cfg.vscuApiVersion; }

  get baseUrl() {
    if (this.cfg.baseUrl) {
      if (this.cfg.mode === 'vscu') return assertVscuAddress(this.cfg.baseUrl);
      let endpoint: URL;
      try { endpoint = new URL(this.cfg.baseUrl); }
      catch { throw new IntegrationError('Enter a valid VSCU HTTP or HTTPS address', undefined, undefined, false); }
      if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
        throw new IntegrationError('VSCU address must be an HTTP or HTTPS URL without credentials, query, or fragment', undefined, undefined, false);
      }
      return `${endpoint.origin}${endpoint.pathname.replace(/\/$/, '')}`;
    }
    if (this.cfg.mode === 'vscu') throw new IntegrationError('Set the VSCU address (e.g. http://192.168.1.5:8088)', undefined, undefined, false);
    return this.cfg.environment === 'production' ? 'https://etims-api.kra.go.ke/etims-api' : 'https://etims-api-sbx.kra.go.ke/etims-api';
  }

  private vscuPath(path: string) {
    const v2Paths: Record<string, string> = {
      '/selectInitOsdcInfo': '/initializer/selectInitInfo',
      '/saveItem': '/items/saveItems',
      '/selectItemsClass': '/itemClass/selectItemsClass',
      '/saveTrnsSalesOsdc': '/trnsSales/saveSales',
    };
    return this.vscuApiVersion === 'v2' ? (v2Paths[path] ?? path) : path;
  }

  private async request<T>(path: string, body: Record<string, unknown>, needKey: boolean): Promise<EtimsResponse<T>> {
    const v2 = this.cfg.mode === 'vscu' && this.vscuApiVersion === 'v2';
    if (needKey && this.cfg.mode === 'oscu' && !this.cfg.cmcKey) {
      throw new IntegrationError('Initialise the eTIMS device first (no communication key yet)', undefined, undefined, false);
    }
    try {
      return await httpJson<EtimsResponse<T>>(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(!v2 ? { tin: this.cfg.tin, bhfId: this.cfg.bhfId, ...(needKey && this.cfg.cmcKey ? { cmcKey: this.cfg.cmcKey } : {}) } : {}),
        },
        body: JSON.stringify({ tin: this.cfg.tin, bhfId: this.cfg.bhfId, ...body }),
        timeoutMs: 20_000,
        // A VSCU is a local service. Never follow its redirect to a different host with taxpayer data.
        redirect: 'manual',
      });
    } catch (err) {
      // "Could not connect" (nothing sent) and "no answer after sending" are different fiscal states.
      throw classifyTransportError(err, this.cfg.mode === 'vscu' ? 'VSCU' : 'KRA eTIMS');
    }
  }

  private async post<T>(path: string, body: Record<string, unknown>, options: { needKey?: boolean; allowCodes?: string[] } = {}): Promise<EtimsResponse<T>> {
    const needKey = options.needKey !== false;
    let r: EtimsResponse<T>;
    if (this.cfg.mode === 'vscu' && !this.vscuApiVersion) {
      // Start with the documented VSCU API. Older VSCU packages expose the
      // installation-guide path, and some older deployments expose the flat
      // OSCU-compatible path. A route is considered unsupported only on HTTP
      // 404; never retry a business rejection against another initializer,
      // since device activation can have fiscal side effects.
      const v2Path = this.vscuPathForV2(path);
      if (!v2Path) throw new IntegrationError(`No VSCU route is configured for ${path}`, undefined, undefined, false);
      this.vscuApiVersion = 'v2';
      try {
        r = await this.request<T>(v2Path, body, needKey);
      } catch (err: any) {
        if (err?.status !== 404) throw err;
        // KRA's v2.0 guide also shows /selectInitInfo as the VSCU activation
        // path. Try it before the older OSCU-style /selectInitOsdcInfo route.
        if (path === '/selectInitOsdcInfo') {
          try {
            r = await this.request<T>('/selectInitInfo', body, needKey);
          } catch (guideErr: any) {
            if (guideErr?.status !== 404) throw guideErr;
            this.vscuApiVersion = 'legacy';
            r = await this.request<T>(path, body, needKey);
          }
        } else {
          this.vscuApiVersion = 'legacy';
          r = await this.request<T>(path, body, needKey);
        }
      }
    } else if (this.cfg.mode === 'vscu' && this.vscuApiVersion !== 'v2') {
      r = await this.request<T>(path, body, needKey);
    } else {
      r = await this.request<T>(this.vscuPath(path), body, needKey);
    }
    const allowed = new Set([OK, ...(options.allowCodes ?? [])]);
    if (!allowed.has(String(r?.resultCd))) {
      if (this.cfg.mode === 'vscu' && path === '/selectInitOsdcInfo' && String(r?.resultCd) === '7' && /reject/i.test(String(r?.resultMsg ?? ''))) {
        throw new IntegrationError(
          'VSCU rejected device initialization (eTIMS 7: rejected). Confirm that KRA has approved this taxpayer for VSCU, and that the KRA PIN, two-digit branch ID, KRA-issued device serial number, and production/test VSCU installation all match the registration. Check the VSCU service log or ask KRA to identify the rejection reason.',
          undefined,
          r,
          false,
        );
      }
      throw new IntegrationError(`eTIMS ${r?.resultCd ?? '?'}: ${r?.resultMsg ?? 'rejected'}`, undefined, r, false);
    }
    return r;
  }

  private vscuPathForV2(path: string) {
    return ({
      '/selectInitOsdcInfo': '/initializer/selectInitInfo',
      '/saveItem': '/items/saveItems',
      '/selectItemsClass': '/itemClass/selectItemsClass',
      '/saveTrnsSalesOsdc': '/trnsSales/saveSales',
    } as Record<string, string>)[path];
  }

  /** Checks only that the configured HTTP service responds; this does not initialise or fiscalize a device. */
  async testConnection() {
    const address = this.baseUrl;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const endpoint = new URL(address);
      const response = await fetch(`${address}/`, { method: 'GET', signal: controller.signal, redirect: 'manual' });
      if (response.status >= 500) throw new IntegrationError(`eTIMS service returned HTTP ${response.status}`, response.status, undefined, true);
      await response.arrayBuffer();
      const offlineNotice = this.cfg.mode === 'vscu' ? ' Keep the shop internet connected: VSCU stops issuing receipt numbers after 24 hours offline.' : '';
      return `HTTP service at ${endpoint.host} responded with ${response.status}; no invoice was submitted.${offlineNotice}`;
    } catch (err: any) {
      if (err instanceof IntegrationError) throw err;
      const host = (() => { try { return new URL(address).host; } catch { return 'configured address'; } })();
      if (err?.name === 'AbortError') throw new IntegrationError(`Timed out reaching the eTIMS service at ${host}`);
      throw new IntegrationError(`Cannot reach the eTIMS service at ${host}: ${err?.message ?? 'connection failed'}`);
    } finally { clearTimeout(timer); }
  }

  async initialize() {
    if (!this.cfg.dvcSrlNo) throw new IntegrationError('Enter the device serial number issued by KRA', undefined, undefined, false);
    const r = await this.post<{ info?: Record<string, string> }>('/selectInitOsdcInfo', { dvcSrlNo: this.cfg.dvcSrlNo }, { needKey: false });
    const info = r.data?.info ?? {};
    const returnedTin = String(info.tin ?? '').toUpperCase();
    const returnedBranch = info.bhfId == null ? '' : String(info.bhfId).padStart(2, '0');
    if (!r.data?.info || returnedTin !== this.cfg.tin.toUpperCase() || returnedBranch !== this.cfg.bhfId) {
      throw new IntegrationError(
        'VSCU did not return initialization details for this KRA PIN and branch. Check that the local VSCU service is running, and that the PIN, branch ID, environment and KRA-issued device serial number match its registration.',
        undefined,
        r,
        false,
      );
    }
    if (this.cfg.mode === 'oscu' && (!info.sdcId || !info.mrcNo || !info.cmcKey)) {
      throw new IntegrationError(
        'KRA eTIMS did not return the SCU ID, MRC number and communication key. Check the KRA PIN, branch ID and KRA-issued device serial number, then try again.',
        undefined,
        r,
        false,
      );
    }
    if (this.cfg.mode === 'vscu' && (!info.sdcId || !info.mrcNo)) {
      throw new IntegrationError('VSCU initialization did not return the SCU ID and MRC number required on KRA receipts.', undefined, r, false);
    }
    const counters = {
      lastInvcNo: optionalCounter(info.lastInvcNo, 'lastInvcNo'),
      lastSaleInvcNo: optionalCounter(info.lastSaleInvcNo, 'lastSaleInvcNo'),
      lastSaleRcptNo: optionalCounter(info.lastSaleRcptNo, 'lastSaleRcptNo'),
    };
    if (this.cfg.mode === 'vscu' && Object.values(counters).some((counter) => counter === undefined)) {
      throw new IntegrationError(
        'VSCU initialization did not return its invoice and receipt counters. Afey POS cannot safely assign the next fiscal numbers; check the VSCU version and its KRA connection, then initialize again.',
        undefined,
        r,
        false,
      );
    }
    return {
      sdcId: info.sdcId, mrcNo: info.mrcNo, cmcKey: info.cmcKey, bhfNm: info.bhfNm, taxprNm: info.taxprNm,
      ...counters,
      ...(this.cfg.mode === 'vscu' ? { vscuApiVersion: this.vscuApiVersion ?? 'legacy' } : {}),
    };
  }

  /** Fetch changed KRA item classifications. `lastReqDt` is the last successful KRA result timestamp. */
  async selectItemClasses(lastReqDt: string) {
    if (!/^\d{14}$/.test(lastReqDt)) throw new IntegrationError('KRA item-class sync needs a 14-digit last request timestamp', undefined, undefined, false);
    const r = await this.post<{ itemClsList?: EtimsItemClassOption[] }>('/selectItemsClass', { lastReqDt }, { allowCodes: ['001'] });
    if (!/^\d{14}$/.test(String(r.resultDt ?? ''))) {
      throw new IntegrationError('VSCU did not return the 14-digit result timestamp needed to sync KRA item classes', undefined, r, false);
    }
    const itemClsList = r.data?.itemClsList ?? [];
    if (!Array.isArray(itemClsList)) throw new IntegrationError('VSCU returned an invalid KRA item-class list', undefined, r, false);
    return { resultDt: r.resultDt!, itemClsList };
  }

  async saveItem(item: EtimsItem) {
    await this.post('/saveItem', item as unknown as Record<string, unknown>);
  }

  async saveSale(sale: EtimsSale) {
    // PLU is local metadata for Tremol's device database, not a field in KRA's sale API.
    const { itemList, orgTrdInvcNo: _orgTrdInvcNo, orgCuInvoiceNo: _orgCuInvoiceNo, ...header } = sale as EtimsSale & { orgTrdInvcNo?: string; orgCuInvoiceNo?: string };
    const kraSale = { ...header, itemList: itemList.map(({ plu: _plu, ...item }) => item) };
    // 994 means overlapping data in KRA's API; surface it as a reconciliation case rather than blindly resending.
    const r = await this.post<Record<string, any>>('/saveTrnsSalesOsdc', kraSale as unknown as Record<string, unknown>, { allowCodes: ['994'] });
    const sig = r.data ? {
      ...r.data,
      curRcptNo: r.data.curRcptNo ?? r.data.rcptNo,
      sdcDateTime: r.data.sdcDateTime ?? r.data.VSCURcptPbctDate,
      sdcId: r.data.sdcId ?? this.cfg.sdcId,
      mrcNo: r.data.mrcNo ?? this.cfg.mrcNo,
    } as EtimsSignature : undefined;
    const receiptNo = Number(sig?.curRcptNo);
    const receiptCount = Number(sig?.totRcptNo);
    if (!sig?.rcptSign || !sig.intrlData || !sig.sdcDateTime || !Number.isSafeInteger(receiptNo) || receiptNo < 0 || !Number.isSafeInteger(receiptCount) || receiptCount < receiptNo || !sig.sdcId || !sig.mrcNo) {
      // "Already recorded" without the signature: a person must look it up, Afey POS will not guess it.
      if (String(r.resultCd) === '994') throw new FiscalDuplicateError(`eTIMS ${r.resultCd}: ${r.resultMsg ?? 'invoice data overlaps an existing record'} (invoice ${sale.invcNo})`, r);
      throw new FiscalUncertainError('eTIMS answered without a complete receipt signature and counters', r);
    }
    return { ...sig, curRcptNo: receiptNo, totRcptNo: receiptCount };
  }
}

function optionalCounter(value: unknown, name: string): number | undefined {
  if (value == null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new IntegrationError(`VSCU returned an invalid ${name}`, undefined, { [name]: value }, false);
  return n;
}

function isLocalVscuHost(hostname: string) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || !host.includes('.')) return true;
  const type = isIP(host);
  if (type === 4) {
    const [a, b] = host.split('.').map(Number);
    return a === 10 || a === 127 || a === 192 && b === 168 || a === 172 && b! >= 16 && b! <= 31 || a === 169 && b === 254;
  }
  if (type === 6) return host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:') || host.startsWith('::ffff:192.168.') || host.startsWith('::ffff:10.');
  return false;
}

/** Offline eTIMS for training and tests: signs deterministically, never contacts KRA. */
export class MockEtimsGateway implements EtimsGateway {
  static items: EtimsItem[] = [];
  static sales: EtimsSale[] = [];
  static failNext = 0;
  /**
   * What the next submissions do, for tests: "timeout" records the invoice but the answer is lost, "disconnected"
   * never reaches it, "reject" is a validation refusal, "duplicate" says already recorded without a signature.
   */
  static script: ('ok' | 'timeout' | 'disconnected' | 'reject' | 'duplicate')[] = [];
  static recorded = new Map<string, EtimsSignature>();
  static initializationCounters: { lastInvcNo?: number; lastSaleInvcNo?: number; lastSaleRcptNo?: number } = {};
  private static receiptCounters = new Map<string, number>();
  private static lastReceipts = new Map<string, EtimsSignature>();
  /** scope: the configuration, so two simulated devices keep separate records. */
  constructor(private scope = '') {}
  private key(sale: EtimsSale) {
    return `${this.scope}:${sale.rcptTyCd}:${sale.trdInvcNo}`;
  }
  async initialize() {
    const counters = { lastInvcNo: 0, lastSaleInvcNo: 0, lastSaleRcptNo: 0, ...MockEtimsGateway.initializationCounters };
    MockEtimsGateway.receiptCounters.set(this.scope, counters.lastSaleRcptNo ?? 0);
    return { sdcId: 'KRACU0100000001', mrcNo: 'WIS00000001', bhfNm: 'Simulated branch', taxprNm: 'Simulated taxpayer', ...counters };
  }
  async testConnection() { return 'Simulator ready; it never contacts a fiscal device or KRA.'; }
  async saveItem(item: EtimsItem) {
    MockEtimsGateway.items.push(item);
  }
  async saveSale(sale: EtimsSale) {
    if (MockEtimsGateway.failNext > 0) {
      MockEtimsGateway.failNext -= 1;
      throw new FiscalDisconnectedError('Network error calling etims (simulated)');
    }
    const step = MockEtimsGateway.script.shift() ?? 'ok';
    if (step === 'disconnected') throw new FiscalDisconnectedError('Simulated eTIMS not reachable');
    if (step === 'reject') throw new IntegrationError('eTIMS 910: Invalid item classification (simulated)', undefined, { resultCd: '910' }, false);
    const existing = MockEtimsGateway.recorded.get(this.key(sale));
    if (existing || step === 'duplicate') throw new FiscalDuplicateError(`eTIMS 994: invoice already recorded (simulated, invoice ${sale.invcNo})`);
    const previousReceiptNo = MockEtimsGateway.receiptCounters.get(this.scope) ?? 0;
    const receiptNo = Number.isSafeInteger(Number(sale.receipt?.rptNo)) && Number(sale.receipt?.rptNo) > 0
      ? Number(sale.receipt.rptNo)
      : previousReceiptNo + 1;
    if (receiptNo <= previousReceiptNo) {
      throw new IntegrationError(`Simulated eTIMS receipt number ${receiptNo} is not after the device counter ${previousReceiptNo}`, undefined, undefined, false);
    }
    MockEtimsGateway.sales.push(sale);
    const sig = {
      curRcptNo: receiptNo, totRcptNo: receiptNo, sdcId: 'KRACU0100000001', mrcNo: 'WIS00000001',
      intrlData: `SIMINTRL${String(sale.invcNo).padStart(8, '0')}`, rcptSign: `SIMSIGN${String(sale.invcNo).padStart(9, '0')}`, sdcDateTime: sale.cfmDt,
    };
    MockEtimsGateway.recorded.set(this.key(sale), sig);
    MockEtimsGateway.receiptCounters.set(this.scope, receiptNo);
    MockEtimsGateway.lastReceipts.set(this.scope, sig);
    if (step === 'timeout') throw new FiscalUncertainError('Simulated eTIMS did not answer in time; it may have recorded the invoice');
    return sig;
  }
  async findSale(sale: EtimsSale) {
    return MockEtimsGateway.recorded.get(this.key(sale)) ?? null;
  }
  getLastReceipt() {
    return MockEtimsGateway.lastReceipts.get(this.scope) ?? null;
  }
}

/** yyyyMMddHHmmss / yyyyMMdd in East Africa Time. */
export function etimsDate(d: Date, withTime = true) {
  const eat = new Date(d.getTime() + 3 * 3600_000);
  const p = (n: number) => String(n).padStart(2, '0');
  const day = `${eat.getUTCFullYear()}${p(eat.getUTCMonth() + 1)}${p(eat.getUTCDate())}`;
  return withTime ? `${day}${p(eat.getUTCHours())}${p(eat.getUTCMinutes())}${p(eat.getUTCSeconds())}` : day;
}
