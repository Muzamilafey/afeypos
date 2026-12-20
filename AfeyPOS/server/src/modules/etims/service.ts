/**
 * KRA eTIMS: sales and credit notes are signed by KRA (OSCU) or the local VSCU.
 *
 * Checkout never waits for KRA: inside the sale's transaction we reserve the next eTIMS invoice number for
 * the branch's device and queue a durable job. The job submits the invoice and stores the receipt
 * signature; connectivity failures retry with backoff (for days if needed), KRA validation errors stop
 * and are listed for the owner to fix. Receipts print the KRA/device QR or a clearly labeled local simulator QR.
 */
import { Types } from 'mongoose';
import { Counter, Customer, FiscalTransaction, IntegrationConfig, Job, Product, Sale, SaleReturn, Tenant, User } from '../../models/index.js';
import { runAsPlatform } from '../../lib/context.js';
import { enqueue, registerJob } from '../../jobs/queue.js';
import { IntegrationError } from '../../integrations/http.js';
import { etimsDate, type EtimsSale, type EtimsSaleLine } from '../../integrations/etims/client.js';
import { EtrGateway, type EtrSignature } from '../../integrations/etims/etr.js';
import { FISCAL_OPEN, statusForError, type FiscalSignature, type FiscalStatus } from '../../integrations/fiscal/adapter.js';
import { configsForTill, openSecrets } from '../integrations/configs.js';
import { etimsGateway, fiscalAdapter } from './adapters.js';
import { digitaxCompletedSignature, digitaxOfflineUrl, digitaxStatus, type DigitaxRecord } from '../../integrations/digitax/client.js';
import { buildDigitaxCreditNotePayload, buildDigitaxSalePayload, digitaxClientForConfig, digitaxTraderReference, ensureDigitaxItem } from './digitaxFiscal.js';
import { logFiscal, recordHealth, withDeviceLock } from './fiscal.js';

type Cfg = InstanceType<typeof IntegrationConfig>;

function isDigitaxItemIdNotFound(err: any) {
  const message = String(err?.body?.message ?? err?.body?.error?.message ?? err?.message ?? '');
  return Number(err?.status) === 400 && /item_id\s+item\s+not\s+found/i.test(message);
}

export { etimsGateway } from './adapters.js';

export function isEtimsSimulator(cfg: { provider: string; settings?: Record<string, any> | null }) {
  return cfg.provider === 'mock';
}

/** KRA tax type from the line's VAT rate unless the product overrides it. */
export function taxType(rateBp: number | null | undefined, override?: string | null): 'A' | 'B' | 'C' | 'D' | 'E' {
  if (override && 'ABCDE'.includes(override)) return override as 'A';
  if (rateBp === 1600) return 'B';
  if (rateBp === 800) return 'E';
  return 'C';
}

export const TAX_RATES = { A: 0, B: 16, C: 0, D: 0, E: 8 } as const;

/** KRA item code: origin KE + item type 2 (finished goods) + package unit + quantity unit + 7-digit sequence. */
async function itemCodeFor(product: any, pkg: string, qtyUnit: string) {
  if (product.etims?.itemCd) return product.etims.itemCd as string;
  const c = await Counter.findOneAndUpdate({ key: 'etims:item' }, { $inc: { seq: 1 } }, { upsert: true, new: true });
  const code = `KE2${pkg}${qtyUnit}${String(c!.seq).padStart(7, '0')}`;
  await Product.updateOne({ _id: product._id }, { $set: { 'etims.itemCd': code } });
  return code;
}

/** KRA unit codes for common base units (U = piece, KG, LTR...). */
const QTY_UNIT: Record<string, string> = { pc: 'U', kg: 'KG', g: 'GRM', l: 'LTR', ml: 'MLT', m: 'MTR', pack: 'PA', ctn: 'CT', case: 'CA', box: 'BX', dozen: 'DZ' };

const r2 = (cents: number) => Math.round(cents) / 100;
const PAYMENT_CODE: Record<string, string> = { cash: '01', credit: '02', bank: '04', card: '05', mpesa: '06', gateway: '06', loyalty: '07', voucher: '07', other: '07' };

export async function etimsConfigForBranch(branchId?: Types.ObjectId | null, tillId?: Types.ObjectId | null) {
  const configs = await configsForTill('etims', branchId, tillId);
  const supported = configs.filter((cfg) => cfg.provider !== 'etr');
  return supported.find((cfg) => cfg.isDefault) ?? supported[0] ?? null;
}

/** The ETR devices a till may sign with: its own, then its branch's, then the ones for the whole business. */
export async function etimsDevicesForTill(branchId?: Types.ObjectId | null, tillId?: Types.ObjectId | null) {
  return (await configsForTill('etims', branchId, tillId)).filter((cfg) => cfg.provider !== 'etr');
}

function configBelongsToTill(cfg: Cfg, branchId: Types.ObjectId, tillId?: Types.ObjectId | null) {
  const same = (a: unknown, b: unknown) => String(a) === String(b);
  if ((cfg.tillIds ?? []).length) return Boolean(tillId && cfg.tillIds.some((id) => same(id, tillId)));
  return !(cfg.branchIds ?? []).length || cfg.branchIds.some((id) => same(id, branchId));
}

async function waitForEtimsService(saleId: Types.ObjectId, configId?: Types.ObjectId) {
  await Sale.updateOne({ _id: saleId }, {
    $set: { etims: { status: 'pending', ...(configId ? { configId } : {}), attempts: 0, queuedWithoutService: true, statusChangedAt: new Date() } },
  });
}

function canReserveFiscalNumbers(cfg: Cfg) {
  try {
    if (cfg.provider === 'digitax') return Boolean(openSecrets(cfg).apiKey && cfg.settings?.digitaxBusinessId);
    if (cfg.provider === 'vscu') return Boolean(cfg.settings?.initializedAt);
    if (cfg.provider === 'oscu') return Boolean(openSecrets(cfg).cmcKey);
    if (cfg.provider === 'mock') return Boolean(cfg.settings?.initializedAt);
    return true;
  } catch {
    return false;
  }
}

/** True if the sale has at least one line whose product is not excluded from eTIMS. */
async function saleHasSendableLine(saleId: Types.ObjectId) {
  const sale = await Sale.findById(saleId, { lines: 1 }).lean();
  const ids = (sale?.lines ?? []).map((l: any) => l.productId).filter(Boolean);
  if (!ids.length) return false;
  const excluded = new Set((await Product.find({ _id: { $in: ids }, $or: [{ 'fiscal.doNotSend': true }, { 'etims.doNotSend': true }] }, { _id: 1 }).lean()).map((p) => String(p._id)));
  return (sale!.lines as any[]).some((l) => l.productId && !excluded.has(String(l.productId)));
}

async function nextInvoiceNo(configId: Types.ObjectId) {
  const c = await Counter.findOneAndUpdate({ key: `etims:invoice:${configId}` }, { $inc: { seq: 1 } }, { upsert: true, new: true });
  return c!.seq;
}

async function nextReceiptNo(configId: Types.ObjectId) {
  const c = await Counter.findOneAndUpdate({ key: `etims:receipt:${configId}` }, { $inc: { seq: 1 } }, { upsert: true, new: true });
  return c!.seq;
}

/** Preserve VSCU's persisted invoice and receipt sequences before assigning new local numbers. */
export async function seedEtimsCounters(configId: Types.ObjectId, info: { lastInvcNo?: number; lastSaleInvcNo?: number; lastSaleRcptNo?: number }) {
  const invoice = Math.max(0, info.lastInvcNo ?? 0, info.lastSaleInvcNo ?? 0);
  const receipt = Math.max(0, info.lastSaleRcptNo ?? 0);
  await Promise.all([
    Counter.updateOne({ key: `etims:invoice:${configId}` }, { $max: { seq: invoice } }, { upsert: true }),
    Counter.updateOne({ key: `etims:receipt:${configId}` }, { $max: { seq: receipt } }, { upsert: true }),
  ]);
}

/** Called inside the checkout transaction: reserve the eTIMS invoice number and queue the submission. */
export async function queueSaleForEtims(saleId: Types.ObjectId, branchId: Types.ObjectId, caps: { modules: readonly string[] }, opts: { tillId?: Types.ObjectId | null; configId?: Types.ObjectId | null; noServiceBehavior?: 'queue' | 'skip' } = {}) {
  // The device the till chose, if it may use it; otherwise the till's own, its branch's, or the business's.
  const allowed = caps.modules.includes('etims') ? await etimsDevicesForTill(branchId, opts.tillId) : [];
  const requested = opts.configId ? allowed.find((c) => String(c._id) === String(opts.configId)) : undefined;
  const cfg = opts.configId
    ? (requested && canReserveFiscalNumbers(requested) ? requested : null)
    : allowed.find(canReserveFiscalNumbers) ?? null;
  // Excluded-only sales should never become fiscal work, including while all devices are disabled.
  if (!(await saleHasSendableLine(saleId))) return;
  if (!cfg) {
    const selected = opts.configId ? await IntegrationConfig.findById(opts.configId) : null;
    if (selected?.kind === 'etims' && selected.provider !== 'etr' && configBelongsToTill(selected, branchId, opts.tillId)) {
      // Keep a disabled or temporarily incomplete selected integration pinned to this sale.
      await waitForEtimsService(saleId, selected._id);
    } else if (!opts.configId && opts.noServiceBehavior !== 'skip') {
      await waitForEtimsService(saleId);
    }
    return;
  }
  // Product exclusions apply consistently to every fiscal provider. If every item is excluded,
  // the sale remains a normal POS sale and no empty fiscal document is queued.
  const invcNo = await nextInvoiceNo(cfg._id);
  const rptNo = await nextReceiptNo(cfg._id);
  const traderInvoiceNumber = cfg.provider === 'digitax' ? digitaxTraderReference('sale', saleId) : undefined;
  const offlineUrl = cfg.provider === 'digitax' ? digitaxOfflineUrl(String(cfg.settings?.digitaxBusinessId ?? ''), String(traderInvoiceNumber ?? '')) : undefined;
  await Sale.updateOne({ _id: saleId }, { $set: { etims: { status: 'pending', configId: cfg._id, invcNo, rptNo, orgInvcNo: 0, attempts: 0, statusChangedAt: new Date(), simulated: isEtimsSimulator(cfg), ...(traderInvoiceNumber ? { device: 'digitax', traderInvoiceNumber, digitaxStatus: 'PENDING', digitaxOfflineUrl: offlineUrl, qrUrl: offlineUrl } : {}) } } });
  await enqueue('etims.submit', { kind: 'sale', id: String(saleId) }, { maxAttempts: cfg.provider === 'digitax' ? 3 : 60, dedupeKey: `etims:sale:${saleId}` });
}

/** Called inside the return transaction: a credit note referencing the original invoice. */
export async function queueReturnForEtims(returnId: Types.ObjectId, sale: { _id: Types.ObjectId; branchId: Types.ObjectId; etims?: { invcNo?: number | null; configId?: Types.ObjectId | null } | null }, caps: { modules: readonly string[] }) {
  if ((sale as any).tims?.configId) return;
  if (!caps.modules.includes('etims') || !sale.etims?.invcNo) return;
  const cfg = sale.etims.configId ? await IntegrationConfig.findById(sale.etims.configId) : await etimsConfigForBranch(sale.branchId);
  if (!cfg) return;
  if (!cfg.enabled) {
    await SaleReturn.updateOne({ _id: returnId }, { $set: { etims: { status: 'pending', configId: cfg._id, attempts: 0, queuedWithoutService: true, statusChangedAt: new Date() } } });
    return;
  }
  const invcNo = await nextInvoiceNo(cfg._id);
  const rptNo = await nextReceiptNo(cfg._id);
  const traderInvoiceNumber = cfg.provider === 'digitax' ? digitaxTraderReference('return', returnId) : undefined;
  const offlineUrl = cfg.provider === 'digitax' ? digitaxOfflineUrl(String(cfg.settings?.digitaxBusinessId ?? ''), String(traderInvoiceNumber ?? '')) : undefined;
  await SaleReturn.updateOne({ _id: returnId }, { $set: { etims: { status: 'pending', configId: cfg._id, invcNo, rptNo, orgInvcNo: sale.etims.invcNo, attempts: 0, statusChangedAt: new Date(), simulated: isEtimsSimulator(cfg), ...(traderInvoiceNumber ? { device: 'digitax', traderInvoiceNumber, digitaxStatus: 'PENDING', digitaxOfflineUrl: offlineUrl, qrUrl: offlineUrl } : {}) } } });
  await enqueue('etims.submit', { kind: 'return', id: String(returnId) }, { maxAttempts: 60, dedupeKey: `etims:return:${returnId}` });
}

export function etimsQrUrl(cfg: Cfg, rcptSign: string, details: { invoiceNo?: number; receiptNo?: number; cuInvoiceNo?: string; cuSerial?: string } = {}) {
  if (isEtimsSimulator(cfg)) {
    const data = new URLSearchParams({
      mode: cfg.provider === 'mock' ? 'etims-simulator' : 'etr-simulator',
      invoice: details.invoiceNo == null ? '' : String(details.invoiceNo),
      receipt: details.receiptNo == null ? '' : String(details.receiptNo),
      cuInvoice: details.cuInvoiceNo ?? '',
      cuSerial: details.cuSerial ?? cfg.settings?.cuSerial ?? cfg.settings?.sdcId ?? 'SIMULATOR',
      signature: rcptSign,
    });
    return `afeypos-sim://receipt?${data.toString()}`;
  }
  const host = cfg.environment === 'production' ? 'https://etims.kra.go.ke' : 'https://etims-sbx.kra.go.ke';
  return `${host}/common/link/etims/receipt/indexEtimsReceiptData?Data=${cfg.settings?.tin ?? ''}${cfg.settings?.bhfId ?? '00'}${rcptSign}`;
}

interface LineIn { productId: Types.ObjectId; name?: string | null; qty?: number | null; unitPriceCents?: number | null; discountCents?: number | null; cartDiscountCents?: number | null; totalCents?: number | null; taxCents?: number | null; taxRateBp?: number | null }

async function buildLines(lines: LineIn[], requireKraClassification: boolean) {
  const products = new Map((await Product.find({ _id: { $in: lines.map((l) => l.productId) } }).lean()).map((p) => [String(p._id), p]));
  const items: EtimsSaleLine[] = [];
  for (const l of lines) {
    const p: any = products.get(String(l.productId));
    // Products the business marked "do not send to KRA" are left off the fiscal invoice entirely.
    if (p?.fiscal?.doNotSend || p?.etims?.doNotSend) continue;
    const itemClsCd = String(p?.etims?.itemClsCd ?? '');
    if (requireKraClassification && !/^\d{10}$/.test(itemClsCd)) {
      throw new IntegrationError(`KRA item classification is missing or invalid for ${p?.name ?? l.name ?? 'an item'}. Sync the KRA classification list and choose its 10-digit code before retrying.`, undefined, undefined, false);
    }
    const i = items.length;
    const qtyUnit = p?.etims?.qtyUnitCd || QTY_UNIT[p?.baseUnit ?? 'pc'] || 'U';
    const pkg = p?.etims?.pkgUnitCd || 'NT';
    const qty = Math.abs(l.qty ?? 0);
    const total = Math.abs(l.totalCents ?? 0);
    const discount = Math.abs((l.discountCents ?? 0) + (l.cartDiscountCents ?? 0));
    const supply = total + discount;
    items.push({
      itemSeq: i + 1, itemCd: p ? await itemCodeFor(p, pkg, qtyUnit) : `KE2NTU${String(i + 1).padStart(7, '0')}`, plu: p?.plu ?? null, itemClsCd: itemClsCd || '99000000',
      itemNm: (l.name ?? p?.name ?? 'Item').slice(0, 200), bcd: p?.barcodes?.[0]?.code ?? null, pkgUnitCd: pkg, pkg: qty, qtyUnitCd: qtyUnit, qty,
      prc: r2(qty ? supply / qty : supply), splyAmt: r2(supply), dcRt: supply ? Math.round((discount / supply) * 10000) / 100 : 0, dcAmt: r2(discount),
      taxTyCd: taxType(l.taxRateBp, p?.etims?.taxTyCd), taxblAmt: r2(total), taxAmt: r2(Math.abs(l.taxCents ?? 0)), totAmt: r2(total),
    });
  }
  return items;
}

function totals(items: EtimsSaleLine[]) {
  const by = { A: [0, 0], B: [0, 0], C: [0, 0], D: [0, 0], E: [0, 0] } as Record<string, [number, number]>;
  for (const it of items) {
    by[it.taxTyCd][0] += it.taxblAmt;
    by[it.taxTyCd][1] += it.taxAmt;
  }
  const f = (n: number) => Math.round(n * 100) / 100;
  const t: Record<string, number> = {};
  for (const k of ['A', 'B', 'C', 'D', 'E']) {
    t[`taxblAmt${k}`] = f(by[k][0]);
    t[`taxAmt${k}`] = f(by[k][1]);
    t[`taxRt${k}`] = TAX_RATES[k as keyof typeof TAX_RATES];
  }
  return { ...t, totTaxblAmt: f(items.reduce((a, i) => a + i.taxblAmt, 0)), totTaxAmt: f(items.reduce((a, i) => a + i.taxAmt, 0)), totAmt: f(items.reduce((a, i) => a + i.totAmt, 0)) } as any;
}

async function header(cashierId: unknown, customerId: unknown) {
  const [cashier, customer, tenant] = await Promise.all([
    cashierId ? User.findById(cashierId, { name: 1 }).lean() : null,
    customerId ? Customer.findById(customerId, { name: 1, kind: 1, phone: 1, taxPin: 1 }).lean() : null,
    runAsPlatform(() => Tenant.findOne({}, { name: 1, contact: 1, settings: 1 }).lean()),
  ]);
  const walkIn = !customer || customer.kind === 'walk_in';
  const custTin = walkIn ? null : ((customer as any).taxPin ?? null);
  return {
    user: { regrId: String(cashierId ?? 'system').slice(0, 20), regrNm: cashier?.name ?? 'POS', modrId: String(cashierId ?? 'system').slice(0, 20), modrNm: cashier?.name ?? 'POS' },
    customer: { custTin, custNm: walkIn ? null : customer!.name },
    receipt: { custTin, custMblNo: walkIn ? null : (customer!.phone ?? null), trdeNm: tenant?.name, adrs: tenant?.contact?.address ?? undefined, topMsg: tenant?.settings?.receiptHeader ?? undefined, btmMsg: tenant?.settings?.receiptFooter ?? undefined, prchrAcptcYn: 'N' as const },
  };
}

async function buildSale(sale: any, requireKraClassification: boolean): Promise<EtimsSale> {
  const items = await buildLines(sale.lines, requireKraClassification);
  const h = await header(sale.cashierId, sale.customerId);
  const main = [...sale.payments].sort((a: any, b: any) => b.amountCents - a.amountCents)[0];
  const at = sale.completedAt ?? sale.createdAt ?? new Date();
  return {
    invcNo: sale.etims.invcNo, orgInvcNo: 0, trdInvcNo: sale.number, ...h.customer, salesTyCd: 'N', rcptTyCd: 'S', pmtTyCd: PAYMENT_CODE[main?.method] ?? '07', salesSttsCd: '02',
    cfmDt: etimsDate(at), salesDt: etimsDate(at, false), totItemCnt: items.length, ...totals(items), prchrAcptcYn: 'N', remark: null, ...h.user,
    receipt: { ...h.receipt, rptNo: sale.etims.rptNo ?? sale.etims.invcNo }, itemList: items,
  };
}

const CREDIT_NOTE_REASON: Record<string, string> = {
  damaged: '03', quality: '03', wrong_item: '11', not_wanted: '06', overcharged: '09', expired: '13', other: '13',
};

export function kraCreditNoteReason(reasonCode?: string | null, isVoid = false) {
  if (isVoid) return '13'; // Other reason; the VSCU spec has no separate void code.
  return CREDIT_NOTE_REASON[String(reasonCode ?? '')] ?? '06'; // Refund
}

async function buildCreditNote(ret: any, requireKraClassification: boolean): Promise<EtimsSale> {
  const sale = await Sale.findById(ret.saleId).lean();
  const byLine = new Map((sale?.lines ?? []).map((l: any) => [String(l._id), l]));
  const lines = ret.lines.map((l: any) => {
    const orig: any = byLine.get(String(l.lineId)) ?? {};
    return { productId: l.productId, name: l.name, qty: l.qty, totalCents: l.refundCents, taxCents: l.taxCents, taxRateBp: orig.taxRateBp, discountCents: 0, cartDiscountCents: 0 };
  });
  const items = await buildLines(lines, requireKraClassification);
  const h = await header(ret.processedBy, ret.customerId);
  const at = ret.createdAt ?? new Date();
  return {
    invcNo: ret.etims.invcNo, orgInvcNo: ret.etims.orgInvcNo, trdInvcNo: ret.number, ...h.customer, salesTyCd: 'N', rcptTyCd: 'R',
    pmtTyCd: ret.refundMethod === 'mpesa' ? '06' : ret.refundMethod === 'card' ? '05' : ret.refundMethod === 'account' ? '02' : '01', salesSttsCd: '02',
    cfmDt: etimsDate(at), salesDt: etimsDate(at, false), rfdDt: etimsDate(at), rfdRsnCd: kraCreditNoteReason(ret.reasonCode, ret.isVoid), totItemCnt: items.length, ...totals(items),
    prchrAcptcYn: 'N', remark: (ret.reason ?? '').slice(0, 400) || null, ...h.user, receipt: { ...h.receipt, rptNo: ret.etims.rptNo ?? ret.etims.invcNo }, itemList: items,
    // ETR devices refer to the original sale by its receipt and CU invoice numbers.
    ...({ orgTrdInvcNo: sale?.number, orgCuInvoiceNo: sale?.etims?.cuInvoiceNo ?? undefined } as object),
  };
}

/** The fields stored when the device or KRA signed (or a status query found the signature). */
export function signedFields(cfg: Cfg, sig: FiscalSignature, via: 'device' | 'status_query' | 'manual', invoiceNo?: number) {
  const etr = cfg.provider === 'etr' ? (sig as EtrSignature) : null;
  return {
    'etims.status': 'signed', 'etims.rcptNo': sig.curRcptNo, 'etims.totRcptNo': sig.totRcptNo, 'etims.intrlData': sig.intrlData, 'etims.rcptSign': sig.rcptSign,
    'etims.sdcId': sig.sdcId ?? cfg.settings?.sdcId, 'etims.mrcNo': sig.mrcNo ?? cfg.settings?.mrcNo, 'etims.sdcDateTime': sig.sdcDateTime, 'etims.signedAt': new Date(),
    'etims.via': via, 'etims.statusChangedAt': new Date(), 'etims.simulated': isEtimsSimulator(cfg),
    // The ETR device gives its own CU invoice number and QR link; eTIMS receipts link to KRA's eTIMS page.
    ...(etr ? {
      'etims.device': 'etr', 'etims.cuInvoiceNo': etr.cuInvoiceNo, 'etims.cuSerial': etr.cuSerial,
      'etims.qrUrl': etr.qrUrl ?? (isEtimsSimulator(cfg) ? etimsQrUrl(cfg, sig.rcptSign, { invoiceNo, receiptNo: sig.curRcptNo, cuInvoiceNo: etr.cuInvoiceNo, cuSerial: etr.cuSerial }) : ''),
    } : { 'etims.qrUrl': etimsQrUrl(cfg, sig.rcptSign, { invoiceNo, receiptNo: sig.curRcptNo, cuSerial: sig.sdcId }) }),
  };
}

/** Claimable by a worker: on its way, and not being sent by another worker right now. */
const CLAIMABLE: FiscalStatus[] = ['pending', 'awaiting_confirmation', 'device_disconnected', 'processing'];
const LEASE_MS = 150_000;

export function fiscalModel(kind: 'sale' | 'return') {
  return (kind === 'sale' ? Sale : SaleReturn) as unknown as typeof Sale;
}

export async function buildFiscalPayload(kind: 'sale' | 'return', doc: any, cfg?: Cfg) {
  // Only OSCU/VSCU submit KRA eTIMS item classifications. TIMS ETR devices use their programmed PLUs.
  const requireKraClassification = !cfg || ['oscu', 'vscu'].includes(cfg.provider);
  return kind === 'sale' ? buildSale(doc, requireKraClassification) : buildCreditNote(doc, requireKraClassification);
}

/**
 * Sends one sale or credit note to its fiscal device, exactly once:
 *  1. the document is claimed (status "processing"), so no other worker sends it at the same time;
 *  2. the device's lease is taken, so one shared device handles one invoice at a time;
 *  3. if an earlier send may have reached the device (no answer, or a worker died while sending), the device is
 *     asked first; where it cannot be asked and a resend could duplicate, it goes to reconciliation instead;
 *  4. the outcome is stored on the document and in the fiscal transaction log.
 * The same invoice number is used on every attempt.
 */
registerJob('etims.submit', async ({ kind, id, quickPoll }: { kind: 'sale' | 'return'; id: string; quickPoll?: boolean }) => {
  const model = fiscalModel(kind);
  const doc: any = await model.findById(id).lean();
  if (!doc?.etims || !FISCAL_OPEN.includes(doc.etims.status)) return;
  if (quickPoll && Number(doc.etims.digitaxPollAttempts ?? 0) >= 3) return;
  let cfg = doc.etims.configId ? await IntegrationConfig.findById(doc.etims.configId) : null;
  if (!cfg && doc.etims.queuedWithoutService) {
    const ready = (await etimsDevicesForTill(doc.branchId, doc.tillId)).find(canReserveFiscalNumbers);
    if (!ready) return;
    const invcNo = await nextInvoiceNo(ready._id);
    const rptNo = await nextReceiptNo(ready._id);
    const traderInvoiceNumber = ready.provider === 'digitax' ? digitaxTraderReference(kind, doc._id) : undefined;
    const offlineUrl = ready.provider === 'digitax' ? digitaxOfflineUrl(String(ready.settings?.digitaxBusinessId ?? ''), String(traderInvoiceNumber ?? '')) : undefined;
    const assigned = {
      configId: ready._id, invcNo, rptNo, orgInvcNo: 0,
      simulated: isEtimsSimulator(ready),
      ...(ready.provider === 'digitax' ? { device: 'digitax', traderInvoiceNumber, digitaxStatus: 'PENDING', digitaxOfflineUrl: offlineUrl, qrUrl: offlineUrl } : {}),
      ...(ready.provider === 'etr' ? { device: 'etr' } : {}),
      statusChangedAt: new Date(),
    };
    const result = await model.updateOne(
      { _id: id, 'etims.status': { $in: FISCAL_OPEN }, 'etims.queuedWithoutService': true, 'etims.configId': { $exists: false } },
      { $set: Object.fromEntries(Object.entries(assigned).map(([key, value]) => [`etims.${key}`, value])), $unset: { 'etims.queuedWithoutService': 1 } },
    );
    if (!result.modifiedCount) return;
    doc.etims = { ...doc.etims, ...assigned, queuedWithoutService: false };
    cfg = ready;
  }
  if (cfg && cfg.enabled && doc.etims.queuedWithoutService) {
    if (!canReserveFiscalNumbers(cfg)) return;
    const invcNo = Number.isSafeInteger(doc.etims.invcNo) && doc.etims.invcNo > 0 ? doc.etims.invcNo : await nextInvoiceNo(cfg._id);
    const rptNo = Number.isSafeInteger(doc.etims.rptNo) && doc.etims.rptNo > 0 ? doc.etims.rptNo : await nextReceiptNo(cfg._id);
    const traderInvoiceNumber = cfg.provider === 'digitax' ? digitaxTraderReference(kind, doc._id) : undefined;
    const offlineUrl = cfg.provider === 'digitax' ? digitaxOfflineUrl(String(cfg.settings?.digitaxBusinessId ?? ''), String(traderInvoiceNumber ?? '')) : undefined;
    const assigned = {
      invcNo, rptNo, orgInvcNo: 0,
      simulated: isEtimsSimulator(cfg),
      ...(cfg.provider === 'digitax' ? { device: 'digitax', traderInvoiceNumber, digitaxStatus: 'PENDING', digitaxOfflineUrl: offlineUrl, qrUrl: offlineUrl } : {}),
      ...(cfg.provider === 'etr' ? { device: 'etr' } : {}),
      statusChangedAt: new Date(),
    };
    const result = await model.updateOne({ _id: id, 'etims.configId': cfg._id, 'etims.queuedWithoutService': true, 'etims.status': { $in: FISCAL_OPEN } }, {
      $set: Object.fromEntries(Object.entries(assigned).map(([key, value]) => [`etims.${key}`, value])),
      $unset: { 'etims.queuedWithoutService': 1 },
    });
    if (!result.modifiedCount) return;
    doc.etims = { ...doc.etims, ...assigned, queuedWithoutService: false };
  }
  // Disabling the integration pauses fiscal submission. The sale remains pending on the document and
  // is rediscovered by the sweeper once that original config is enabled again.
  if (cfg && !cfg.enabled) return;
  const ref = { kind, id: doc._id, number: doc.number, invcNo: doc.etims.invcNo, branchId: doc.branchId, attempt: (doc.etims.attempts ?? 0) + 1 };
  if (!cfg) {
    if (doc.etims.queuedWithoutService) return;
    await model.updateOne({ _id: id }, { $set: { 'etims.status': 'failed', 'etims.error': 'eTIMS configuration removed', 'etims.statusChangedAt': new Date() } });
    return;
  }
  const now = new Date();
  const before: any = await model.findOneAndUpdate(
    { _id: id, 'etims.status': { $in: CLAIMABLE }, $or: [{ 'etims.claimUntil': null }, { 'etims.claimUntil': { $lt: now } }] },
    { $set: { 'etims.status': 'processing', 'etims.claimUntil': new Date(now.getTime() + LEASE_MS), 'etims.lastAttemptAt': now } },
    { new: false, projection: { etims: 1 } },
  ).lean();
  // Another worker is sending it right now; its outcome stands (the sweep picks it up if that worker died).
  if (!before) return;
  const prev = before.etims.status as FiscalStatus;
  const adapter = fiscalAdapter(cfg);
  const caps = adapter.getCapabilities();
  const operation = kind === 'sale' ? 'invoice' : 'credit_note';
  const settle = (set: Record<string, unknown>, inc = true) => model.updateOne({ _id: id }, { $set: { 'etims.statusChangedAt': new Date(), ...set }, $unset: { 'etims.claimUntil': 1 }, ...(inc ? { $inc: { 'etims.attempts': 1 } } : {}) });

  if (cfg.provider === 'digitax') {
    const scheduleDigitaxPoll = async (attempt: number) => {
      if (attempt > 3) return;
      await enqueue('etims.submit', { kind, id, quickPoll: true }, {
        runAt: new Date(Date.now() + 250), maxAttempts: 3,
        dedupeKey: `etims:${kind}:${id}:digitax-poll:${attempt}`,
      });
    };
    let mayHaveReached = Boolean(doc.etims.digitaxMayHaveReached);
    try {
      await withDeviceLock(cfg._id, LEASE_MS, async () => {
        if (!(await IntegrationConfig.exists({ _id: cfg._id, enabled: true }))) {
          await model.updateOne({ _id: id, 'etims.status': 'processing' }, { $set: { 'etims.status': 'pending', 'etims.statusChangedAt': new Date() }, $unset: { 'etims.claimUntil': 1 } });
          return;
        }
        const client = digitaxClientForConfig(cfg);
        const traderInvoiceNumber = String(doc.etims.traderInvoiceNumber || digitaxTraderReference(kind, doc._id));
        const at = new Date(kind === 'sale' ? (doc.completedAt ?? doc.createdAt ?? new Date()) : (doc.createdAt ?? new Date()));
        let record: DigitaxRecord | null = null;
        const hadReached = mayHaveReached;

        if (kind === 'sale' && doc.etims.digitaxId) {
          try { record = await client.getSale(String(doc.etims.digitaxId)); }
          catch (err: any) { if (Number(err?.status) !== 404) throw err; }
        }
        if (!record && (hadReached || doc.etims.digitaxId)) {
          record = kind === 'sale'
            ? await client.findSaleByTrader(traderInvoiceNumber, at)
            : await client.findCreditNoteByTrader(traderInvoiceNumber);
        }

        // DigiTax permits a failed trader reference to be retried. Only the explicit administrator retry action sets this marker.
        if (record && digitaxStatus(record) === 'FAILED' && doc.etims.resendConfirmedBy) record = null;

        const persistRecord = async (answer: DigitaxRecord, via: 'device' | 'status_query') => {
          const status = digitaxStatus(answer);
          const externalId = String(answer.id ?? answer.digitax_id ?? answer.sale_id ?? doc.etims.digitaxId ?? '');
          const offline = String(answer.offline_url ?? doc.etims.digitaxOfflineUrl ?? '');
          const common: Record<string, unknown> = {
            'etims.digitaxMayHaveReached': true, 'etims.digitaxStatus': status, 'etims.digitaxResponse': answer,
            'etims.digitaxPolledAt': new Date(), ...(externalId ? { 'etims.digitaxId': externalId } : {}),
            ...(offline ? { 'etims.digitaxOfflineUrl': offline } : {}),
          };
          if (status === 'PENDING') {
            const previousPolls = Number(doc.etims.digitaxPollAttempts ?? 0);
            const pollAttempts = previousPolls + (via === 'status_query' && previousPolls < 3 ? 1 : 0);
            await settle({ ...common, 'etims.status': 'awaiting_confirmation', 'etims.digitaxPollAttempts': pollAttempts, 'etims.error': 'DigiTax has queued this invoice. It is not yet confirmed by KRA; AfeyPOS will check again automatically.' });
            await model.updateOne({ _id: id }, { $set: { 'etims.qrUrl': offline || doc.etims.qrUrl || '' }, $unset: { 'etims.resendConfirmedBy': 1 } });
            if (via === 'device') await scheduleDigitaxPoll(1);
            else if (pollAttempts < 3) await scheduleDigitaxPoll(pollAttempts + 1);
            await logFiscal({ cfg, operation: via === 'device' ? operation : 'status_query', doc: ref, outcome: 'pending', ok: true, request: { trader_invoice_number: traderInvoiceNumber }, response: answer });
            await recordHealth(cfg._id, true, 'DigiTax queued an invoice; waiting for eTIMS status');
            return;
          }
          if (status === 'FAILED') {
            const message = String(answer.kra_response_message ?? answer.error_message ?? answer.message ?? 'DigiTax reports that eTIMS rejected this transaction.');
            await settle({ ...common, 'etims.status': 'rejected', 'etims.error': message });
            await logFiscal({ cfg, operation: via === 'device' ? operation : 'status_query', doc: ref, outcome: 'rejected', ok: false, request: { trader_invoice_number: traderInvoiceNumber }, response: answer });
            return;
          }
          if (status === 'SUBMITTED' || status === 'UNKNOWN') {
            const message = status === 'SUBMITTED'
              ? 'DigiTax reports SUBMITTED without final eTIMS data. Contact DigiTax support before any retry.'
              : 'DigiTax returned an unrecognized or incomplete status. Review the saved response before retrying.';
            await settle({ ...common, 'etims.status': 'requires_reconciliation', 'etims.error': message });
            await logFiscal({ cfg, operation: via === 'device' ? operation : 'status_query', doc: ref, outcome: 'requires_reconciliation', ok: false, request: { trader_invoice_number: traderInvoiceNumber }, response: answer });
            return;
          }
          const signature = digitaxCompletedSignature(answer);
          if (!signature) {
            await settle({ ...common, 'etims.status': 'requires_reconciliation', 'etims.error': 'DigiTax reported COMPLETED without the required KRA invoice number, signature, internal data, or eTIMS URL. Review the saved response.' });
            await logFiscal({ cfg, operation: via === 'device' ? operation : 'status_query', doc: ref, outcome: 'requires_reconciliation', ok: false, response: answer });
            return;
          }
          await model.updateOne({ _id: id }, {
            $set: {
              ...common, 'etims.status': 'signed', 'etims.device': 'digitax', 'etims.via': via,
              'etims.digitaxStatus': 'COMPLETED', 'etims.digitaxInvoiceNo': signature.invoiceNumber,
              'etims.digitaxSerialNo': signature.serialNumber ?? '', 'etims.digitaxDate': signature.date, 'etims.digitaxTime': signature.time,
              'etims.digitaxOfflineUrl': signature.offlineUrl ?? offline, 'etims.intrlData': signature.internalData,
              'etims.rcptSign': signature.signature, 'etims.rcptNo': signature.receiptNumber ?? 0,
              'etims.sdcId': signature.serialNumber ?? '', 'etims.sdcDateTime': signature.date + ' ' + signature.time,
              'etims.qrUrl': signature.etimsUrl, 'etims.signedAt': new Date(), 'etims.statusChangedAt': new Date(),
            },
            $unset: { 'etims.error': 1, 'etims.claimUntil': 1, 'etims.resendConfirmedBy': 1 },
            $inc: { 'etims.attempts': 1 },
          });
          await logFiscal({ cfg, operation: via === 'device' ? operation : 'status_query', doc: ref, outcome: 'signed', ok: true, request: { trader_invoice_number: traderInvoiceNumber }, response: answer });
          await recordHealth(cfg._id, true, 'DigiTax returned completed KRA invoice data');
        };

        if (record) { await persistRecord(record, 'status_query'); return; }
        if (hadReached && !doc.etims.resendConfirmedBy) {
          const pollAttempts = Number(doc.etims.digitaxPollAttempts ?? 0);
          if (pollAttempts < 3) {
            const completedPolls = pollAttempts + 1;
            await settle({ 'etims.status': 'awaiting_confirmation', 'etims.digitaxStatus': 'PENDING', 'etims.digitaxPollAttempts': completedPolls, 'etims.error': 'DigiTax has not returned this invoice yet. AfeyPOS will check the same reference again.' });
            await logFiscal({ cfg, operation: 'status_query', doc: ref, outcome: 'pending', ok: true, request: { trader_invoice_number: traderInvoiceNumber }, response: { found: false, pollAttempt: completedPolls } });
            await scheduleDigitaxPoll(completedPolls + 1);
            return;
          }
          const message = 'DigiTax has no visible record yet for this trader invoice reference. AfeyPOS will not submit it again automatically; check the DigiTax dashboard and reconcile it here.';
          await settle({ 'etims.status': 'requires_reconciliation', 'etims.digitaxStatus': 'UNKNOWN', 'etims.error': message });
          await logFiscal({ cfg, operation: 'status_query', doc: ref, outcome: 'requires_reconciliation', ok: false, request: { trader_invoice_number: traderInvoiceNumber }, response: { found: false }, error: message });
          return;
        }

        let payload: DigitaxRecord;
        if (kind === 'sale') payload = await buildDigitaxSalePayload(doc, cfg, traderInvoiceNumber);
        else {
          const original = await Sale.findById(doc.saleId).lean();
          if (!original || original.etims?.status !== 'signed' || original.etims?.digitaxStatus !== 'COMPLETED' || !original.etims?.digitaxId) {
            await settle({ 'etims.status': 'awaiting_confirmation', 'etims.digitaxStatus': 'PENDING', 'etims.error': 'Waiting for the original sale to receive DigiTax COMPLETED status before this credit note can be sent.' }, false);
            return;
          }
          doc.etims.digitaxOriginalSaleId = String(original.etims.digitaxId);
          payload = await buildDigitaxCreditNotePayload(doc, cfg, traderInvoiceNumber, original);
        }

        const submitAttempts = Number(doc.etims.digitaxSubmitAttempts ?? 0);
        if (submitAttempts >= 3 && !doc.etims.resendConfirmedBy) {
          const message = 'AfeyPOS stopped automatic DigiTax submissions after three requests. An administrator can review the saved response and explicitly retry if appropriate.';
          await settle({ 'etims.status': 'failed', 'etims.error': message, 'etims.digitaxStatus': 'NOT_SUBMITTED' });
          await logFiscal({ cfg, operation, doc: ref, outcome: 'failed', ok: false, error: message, request: { trader_invoice_number: traderInvoiceNumber } });
          return;
        }

        const offline = digitaxOfflineUrl(String(cfg.settings?.digitaxBusinessId ?? ''), traderInvoiceNumber);
        await model.updateOne({ _id: id }, {
          $set: {
            'etims.traderInvoiceNumber': traderInvoiceNumber, 'etims.digitaxOriginalSaleId': doc.etims.digitaxOriginalSaleId,
            'etims.digitaxMayHaveReached': true, 'etims.digitaxStatus': 'PENDING', 'etims.digitaxOfflineUrl': offline,
            'etims.qrUrl': offline, 'etims.lastAttemptAt': new Date(),
          },
          // Consume the audited resend authorization before POST so a process crash cannot reuse it.
          ...(doc.etims.resendConfirmedBy ? { $unset: { 'etims.resendConfirmedBy': 1 } } : {}),
          $inc: { 'etims.digitaxSubmitAttempts': 1 },
        });
        mayHaveReached = true;
        let submitting = true;
        try {
          let created: DigitaxRecord;
          if (kind === 'sale') {
            try { created = await client.createSale(payload); }
            catch (err: any) {
              // A 400 item lookup rejection is definitive: DigiTax did not queue this invoice. Refresh each
              // product's DigiTax ID by its AfeyPOS barcode, then make one corrected attempt.
              if (!isDigitaxItemIdNotFound(err)) throw err;
              if (submitAttempts + 1 >= 3) throw err;
              mayHaveReached = false;
              payload = await buildDigitaxSalePayload(doc, cfg, traderInvoiceNumber, { refreshItemIds: true });
              await model.updateOne({ _id: id }, { $set: { 'etims.digitaxMayHaveReached': true }, $inc: { 'etims.digitaxSubmitAttempts': 1 } });
              mayHaveReached = true;
              created = await client.createSale(payload);
            }
          } else created = await client.createCreditNote(payload);
          submitting = false;
          await persistRecord(created, 'device');
        } catch (err: any) {
          if (submitting && Number(err?.status) >= 400 && Number(err?.status) < 500 && Number(err?.status) !== 429) mayHaveReached = false;
          if (submitting && err?.fiscal === 'disconnected') mayHaveReached = false;
          throw err;
        }
      });
    } catch (err: any) {
      const { status, retry } = statusForError(err);
      const next = status === 'pending' ? (mayHaveReached ? 'awaiting_confirmation' : 'pending') : status;
      const message = String(err?.message ?? err).slice(0, 300);
      await settle({ 'etims.status': next, 'etims.error': message, 'etims.digitaxMayHaveReached': mayHaveReached, 'etims.digitaxStatus': mayHaveReached ? 'UNKNOWN' : 'NOT_SUBMITTED' });
      await logFiscal({ cfg, operation, doc: ref, outcome: next, ok: false, error: message, response: (err as any)?.body });
      if (next === 'device_disconnected') await recordHealth(cfg._id, false, message);
      if (retry) throw err;
    }
    return;
  }

  let payload: EtimsSale;
  try {
    payload = await buildFiscalPayload(kind, doc, cfg);
  } catch (err: any) {
    await settle({ 'etims.status': 'failed', 'etims.error': `Could not prepare the invoice: ${String(err?.message ?? err).slice(0, 250)}` }, false);
    return;
  }

  let entered = false;
  try {
    await withDeviceLock(cfg._id, LEASE_MS, async () => {
      entered = true;
      if (!(await IntegrationConfig.exists({ _id: cfg._id, enabled: true }))) {
        await model.updateOne({ _id: id, 'etims.status': 'processing' }, { $set: { 'etims.status': 'pending', 'etims.statusChangedAt': new Date() }, $unset: { 'etims.claimUntil': 1 } });
        return;
      }
      // Maybe sent before: ask the device first, never send blindly.
      const maybeSent = (prev === 'awaiting_confirmation' || prev === 'processing') && !doc.etims.resendConfirmedBy;
      if (maybeSent) {
        const unmappedEtrAnswer = cfg.provider === 'etr' && /^(?:ETR device did not sign the invoice:|ETR program answered without a recognized CU invoice number:)/.test(String(doc.etims.error ?? ''));
        if (unmappedEtrAnswer) {
          const saved = await FiscalTransaction.findOne({ docId: doc._id, operation, response: { $exists: true, $ne: null } }).sort({ at: -1 }).lean();
          if (saved?.response) {
            try {
              const signature = new EtrGateway({
                connection: cfg.settings?.connection === 'folder' || cfg.settings?.connection === 'simulator' ? cfg.settings.connection : 'http', profile: cfg.settings?.protocol === 'imaster_v2' ? 'imaster_v2' : 'generic',
                url: cfg.settings?.url, invoicePath: cfg.settings?.invoicePath, inbox: cfg.settings?.inbox, outbox: cfg.settings?.outbox,
                cuSerial: cfg.settings?.cuSerial, timeoutSeconds: Number(cfg.settings?.timeoutSeconds) || undefined,
                fieldInvoice: cfg.settings?.fieldInvoice, fieldSerial: cfg.settings?.fieldSerial, fieldQr: cfg.settings?.fieldQr, fieldDate: cfg.settings?.fieldDate,
                statusPath: cfg.settings?.statusPath || undefined,
              }).parseSignature(saved.response);
              await settle({ ...signedFields(cfg, signature, 'device', doc.etims.invcNo) });
              await model.updateOne({ _id: id }, { $unset: { 'etims.error': 1, 'etims.claimUntil': 1, 'etims.resendConfirmedBy': 1 } });
              await logFiscal({ cfg, operation: 'reconcile', doc: ref, outcome: 'signed', ok: true, response: signature, note: 'Reprocessed the saved ETR answer using the configured CU invoice field; the invoice was not resent.' });
              await recordHealth(cfg._id, true, 'Recovered the CU invoice number from the saved ETR answer');
              return;
            } catch {
              // Still no recognized CU number with the current mapping; continue to a documented status query or manual reconciliation.
            }
          }
        }
        if (caps.transactionStatus) {
          const t0 = Date.now();
          try {
            const answer = await adapter.getTransactionStatus(payload);
            if (answer.found) {
              await settle({ ...signedFields(cfg, answer.signature, 'status_query', doc.etims.invcNo) }, true);
              await model.updateOne({ _id: id }, { $unset: { 'etims.error': 1 } });
              await logFiscal({ cfg, operation: 'status_query', doc: ref, outcome: 'signed', ok: true, request: { invcNo: payload.invcNo, trdInvcNo: payload.trdInvcNo }, response: answer.signature, durationMs: Date.now() - t0 });
              await recordHealth(cfg._id, true, 'Answered a status query');
              return;
            }
            await logFiscal({ cfg, operation: 'status_query', doc: ref, outcome: 'not_recorded', ok: true, request: { invcNo: payload.invcNo, trdInvcNo: payload.trdInvcNo }, response: answer.raw ?? { found: false }, durationMs: Date.now() - t0 });
          } catch (err: any) {
            const { status } = statusForError(err);
            const next = status === 'rejected' || status === 'pending' ? 'awaiting_confirmation' : status;
            await settle({ 'etims.status': next, 'etims.error': String(err?.message ?? err).slice(0, 300) });
            await logFiscal({ cfg, operation: 'status_query', doc: ref, outcome: next, ok: false, error: String(err?.message ?? err), durationMs: Date.now() - t0 });
            if (next === 'requires_reconciliation') return;
            throw err;
          }
        } else if (!caps.safeResend) {
          // Cannot ask, and sending again could create a second fiscal record: a person decides.
          await settle({ 'etims.status': 'requires_reconciliation', 'etims.error': 'The device may have signed this invoice but its answer was lost, and it cannot be asked. Check the device journal, then record the signature or confirm it was not signed.' }, false);
          await logFiscal({ cfg, operation: 'reconcile', doc: ref, outcome: 'requires_reconciliation', ok: false, error: 'Uncertain send; device has no status query' });
          return;
        }
      }
      const t0 = Date.now();
      try {
        const sig = kind === 'sale' ? await adapter.submitInvoice(payload) : await adapter.submitCreditNote(payload);
        await model.updateOne({ _id: id }, { $set: signedFields(cfg, sig, 'device', doc.etims.invcNo), $inc: { 'etims.attempts': 1 }, $unset: { 'etims.error': 1, 'etims.claimUntil': 1, 'etims.resendConfirmedBy': 1 } });
        await logFiscal({ cfg, operation, doc: ref, outcome: 'signed', ok: true, request: payload, response: sig, durationMs: Date.now() - t0 });
        await recordHealth(cfg._id, true, 'Signed an invoice');
      } catch (err: any) {
        const { status, retry } = statusForError(err);
        const message = String(err?.message ?? err).slice(0, 300);
        await settle({ 'etims.status': status, 'etims.error': message });
        await logFiscal({ cfg, operation, doc: ref, outcome: status, ok: false, error: message, request: payload, response: err?.body, durationMs: Date.now() - t0 });
        if (status === 'device_disconnected') await recordHealth(cfg._id, false, message);
        if (retry) throw err; // retried by the job queue with backoff
      }
    });
  } catch (err: any) {
    // Lease not obtained (device busy): give the document back as it was and try again shortly. Anything that
    // went wrong after the lease was taken may have happened after sending, so it is checked before any resend.
    const back = entered || prev === 'processing' ? 'awaiting_confirmation' : prev;
    await model.updateOne({ _id: id, 'etims.status': 'processing' }, { $set: { 'etims.status': back, 'etims.error': String(err?.message ?? err).slice(0, 300) }, $unset: { 'etims.claimUntil': 1 } });
    throw err;
  }
});

/**
 * Safety net, run by the scheduler: invoices whose job was lost or gave up (a device off for days), or whose
 * worker died mid-send, are queued again. The submit job's status check keeps this from sending anything twice.
 */
export async function sweepFiscalQueue(now = new Date()) {
  let queued = 0;
  const bucket = Math.floor(now.getTime() / (10 * 60_000));
  for (const kind of ['sale', 'return'] as const) {
    const model = fiscalModel(kind);
    const open: any[] = await model.find({ 'etims.status': { $in: FISCAL_OPEN }, $or: [{ 'etims.claimUntil': null }, { 'etims.claimUntil': { $lt: now } }] }, { _id: 1, etims: 1, branchId: 1, tillId: 1 }).limit(500).lean();
    for (const d of open) {
      if (d.etims?.configId) {
        const config = await IntegrationConfig.findOne({ _id: d.etims.configId, enabled: true });
        if (!config || (d.etims?.queuedWithoutService && !canReserveFiscalNumbers(config))) continue;
      } else if (d.etims?.queuedWithoutService) {
        if (!(await etimsDevicesForTill(d.branchId, d.tillId)).some(canReserveFiscalNumbers)) continue;
      } else continue;
      const active = await Job.exists({ type: 'etims.submit', 'payload.id': String(d._id), status: { $in: ['queued', 'running'] } });
      if (active) continue;
      await enqueue('etims.submit', { kind, id: String(d._id) }, { maxAttempts: 60, dedupeKey: `etims:${kind}:${d._id}:sweep:${bucket}` });
      queued++;
    }
  }
  return queued;
}

/** A device just came back: send what is waiting for it now instead of at the next backoff. */
export async function hurryFiscalQueue(configId?: Types.ObjectId) {
  const ids = configId ? [
    ...(await Sale.find({ 'etims.configId': configId, 'etims.status': { $in: FISCAL_OPEN } }, { _id: 1 }).lean()),
    ...(await SaleReturn.find({ 'etims.configId': configId, 'etims.status': { $in: FISCAL_OPEN } }, { _id: 1 }).lean()),
  ].map((doc) => String(doc._id)) : undefined;
  await Job.updateMany({ type: 'etims.submit', status: 'queued', ...(ids ? { 'payload.id': { $in: ids } } : {}) }, { $set: { runAt: new Date() } });
}

/** Pause waiting jobs; the fiscal obligation remains on each sale/return and is swept on re-enable. */
export async function pauseFiscalQueue(configId: Types.ObjectId) {
  const [sales, returns] = await Promise.all([
    Sale.find({ 'etims.configId': configId, 'etims.status': { $in: FISCAL_OPEN } }, { _id: 1 }).lean(),
    SaleReturn.find({ 'etims.configId': configId, 'etims.status': { $in: FISCAL_OPEN } }, { _id: 1 }).lean(),
  ]);
  const ids = [...sales, ...returns].map((doc) => String(doc._id));
  if (!ids.length) return 0;
  const result = await Job.updateMany({ type: 'etims.submit', status: 'queued', 'payload.id': { $in: ids } }, {
    $set: { status: 'paused', lastError: 'eTIMS integration disabled; fiscal submission will resume when re-enabled.', completedAt: new Date() },
    $unset: { lockedUntil: 1 },
  });
  return result.modifiedCount;
}

/** Registers (or updates) a product as an eTIMS item on every configured device. */
export async function queueItemRegistration(productId: Types.ObjectId, caps: { modules: readonly string[] }) {
  if (!caps.modules.includes('etims')) return;
  if (!(await IntegrationConfig.exists({ kind: 'etims', enabled: true }))) return;
  await enqueue('etims.item', { productId: String(productId) }, { maxAttempts: 30, dedupeKey: `etims:item:${productId}:${Date.now() >> 16}` });
}

registerJob('etims.item', async ({ productId }: { productId: string }) => {
  const p: any = await Product.findById(productId).lean();
  if (!p) return;
  // The business chose not to send this item to KRA: do not register it.
  if (p.fiscal?.doNotSend || p.etims?.doNotSend) return;
  const qtyUnit = p.etims?.qtyUnitCd || QTY_UNIT[p.baseUnit] || 'U';
  const pkg = p.etims?.pkgUnitCd || 'NT';
  const itemCd = await itemCodeFor(p, pkg, qtyUnit);
  // ETR (TIMS) devices do not keep an item list.
  const configs = await IntegrationConfig.find({ kind: 'etims', enabled: true, provider: { $ne: 'etr' } });
  try {
    for (const cfg of configs) {
      if (cfg.provider === 'digitax') {
        await ensureDigitaxItem(p, cfg);
        continue;
      }
      const configuredClass = String(p.etims?.itemClsCd ?? '');
      if (!isEtimsSimulator(cfg) && !/^\d{10}$/.test(configuredClass)) {
        throw new IntegrationError(`KRA item classification is missing or invalid for ${p.name}. Choose an active 10-digit code from the synced KRA list before registering this item.`, undefined, undefined, false);
      }
      await etimsGateway(cfg).saveItem({
        itemCd, itemClsCd: configuredClass || (isEtimsSimulator(cfg) ? '99000000' : ''), itemTyCd: '2', itemNm: p.name.slice(0, 200), orgnNatCd: 'KE', pkgUnitCd: pkg, qtyUnitCd: qtyUnit,
        taxTyCd: taxType(p.taxRateBp ?? 1600, p.etims?.taxTyCd), bcd: p.barcodes?.[0]?.code ?? null, dftPrc: (p.prices?.retail ?? 0) / 100, isrcAplcbYn: 'N', useYn: p.active ? 'Y' : 'N',
        regrId: 'afeypos', regrNm: 'Afey POS', modrId: 'afeypos', modrNm: 'Afey POS',
      });
    }
    await Product.updateOne({ _id: p._id }, { $set: { 'etims.registeredAt': new Date() }, $unset: { 'etims.error': 1 } });
  } catch (err: any) {
    await Product.updateOne({ _id: p._id }, { $set: { 'etims.error': String(err?.message ?? err).slice(0, 300) } });
    if (!(err instanceof IntegrationError) || err.retryable) throw err;
  }
});
