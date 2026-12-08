import { IntegrationConfig, Product, StockLevel, Warehouse, Customer, Sale, Tenant } from '../../models/index.js';
import { IntegrationError } from '../../integrations/http.js';
import { DigitaxClient, digitaxDate, digitaxStatus, type DigitaxRecord } from '../../integrations/digitax/client.js';
import { openSecrets } from '../integrations/configs.js';
import { env } from '../../config/env.js';

type Cfg = InstanceType<typeof IntegrationConfig>;
const r2 = (cents: number) => Math.round(cents) / 100;
const UNIT: Record<string, string> = { pc: 'U', kg: 'KG', g: 'GRM', l: 'LTR', ml: 'MLT', m: 'MTR', pack: 'PA', ctn: 'CT', case: 'CA', box: 'BX', dozen: 'DZ' };
const TAX_RATE: Record<string, number> = { A: 0, B: 16, C: 0, D: 0, E: 8 };

export function digitaxClientForConfig(cfg: Cfg) { return new DigitaxClient(String(openSecrets(cfg).apiKey ?? '')); }

/** DigiTax callbacks have no documented request signature; use an opaque tenant callback token and only wake a poll. */
export async function digitaxCallbackUrl(cfg: Cfg): Promise<string | undefined> {
  let root: URL;
  try { root = new URL(env().API_PUBLIC_URL); } catch { return undefined; }
  if (root.protocol !== 'https:' || ['localhost', '127.0.0.1', '::1'].includes(root.hostname)) return undefined;
  const tenantId = String((cfg as any).tenantId ?? '');
  if (!/^[a-f0-9]{24}$/i.test(tenantId)) return undefined;
  const tenant: any = await Tenant.findById(tenantId, { callbackToken: 1 }).lean();
  if (!tenant?.callbackToken) return undefined;
  if (root.search || root.hash) return undefined;
  const base = root.toString().replace(/\/+$/, '');
  return `${base}/api/v1/hooks/etims/digitax/${tenantId}/${encodeURIComponent(String(tenant.callbackToken))}/${cfg._id}`;
}
export function digitaxTraderReference(kind: 'sale' | 'return', id: unknown) { return 'AF-' + (kind === 'sale' ? 'S-' : 'C-') + String(id).replace(/[^A-Za-z0-9]/g, ''); }

export function digitaxTaxType(rateBp: number | null | undefined, override?: string | null): 'A' | 'B' | 'C' | 'D' | 'E' {
  const code = String(override ?? '').toUpperCase();
  if (['A', 'B', 'C', 'D', 'E'].includes(code)) {
    if (TAX_RATE[code] !== (rateBp == null ? 1600 : rateBp / 100)) throw new IntegrationError('Product tax category ' + code + ' does not match its configured VAT rate; correct the product tax mapping before submitting to DigiTax.', undefined, undefined, false);
    return code as 'A' | 'B' | 'C' | 'D' | 'E';
  }
  if (rateBp === 1600) return 'B';
  if (rateBp === 800) return 'E';
  if (rateBp === 0) throw new IntegrationError('A 0% product needs an explicit DigiTax/KRA tax category: A exempt, C zero-rated, or D non-VAT.', undefined, undefined, false);
  throw new IntegrationError('DigiTax supports tax rates 0%, 8%, and 16%; configure a KRA tax category on this product.', undefined, undefined, false);
}

async function productStock(p: any, cfg: Cfg) {
  if (!p.trackStock) return 0;
  let warehouseIds: unknown[] | undefined;
  if (cfg.branchIds?.length) {
    const warehouses = await Warehouse.find({ branchId: { $in: cfg.branchIds } }, { _id: 1 }).lean();
    warehouseIds = warehouses.map((w: any) => w._id);
    if (!warehouseIds.length) return 0;
  }
  const levels = await StockLevel.find({ productId: p._id, ...(warehouseIds ? { warehouseId: { $in: warehouseIds } } : {}) }, { qty: 1 }).lean();
  return Math.max(0, levels.reduce((n: number, l: any) => n + Number(l.qty ?? 0), 0));
}

async function saveItemMapping(product: any, cfg: Cfg, item: { id: string; code?: string; status: string; response: unknown; barcode?: string; creationMayHaveReached?: boolean }) {
  const current = Array.isArray(product.etims?.digitaxItems) ? product.etims.digitaxItems : [];
  const others = current.filter((m: any) => String(m.configId) !== String(cfg._id));
  others.push({ configId: cfg._id, itemId: item.id, etimsItemCode: item.code, status: item.status, registeredAt: item.status === 'COMPLETED' ? new Date() : undefined, response: item.response, barcode: item.barcode, creationMayHaveReached: Boolean(item.creationMayHaveReached) });
  await Product.updateOne({ _id: product._id }, { $set: { 'etims.digitaxItems': others } });
  product.etims = { ...(product.etims ?? {}), digitaxItems: others };
}

/** Creates/finds one DigiTax item without blind duplicate creates and waits for its real eTIMS item code. */
export async function ensureDigitaxItem(product: any, cfg: Cfg, options: { refreshByBarcode?: boolean } = {}): Promise<{ itemId: string; etimsItemCode: string }> {
  if (product.etims?.doNotSend) throw new IntegrationError('This product is excluded from eTIMS.', undefined, undefined, false);
  const digitaxClassCode = String(product.etims?.digitaxItemClassCode ?? '').trim();
  const kraClassCode = String(product.etims?.itemClsCd ?? '').trim();
  const classCode = digitaxClassCode || kraClassCode;
  const validClassCode = digitaxClassCode ? /^[1-9]\d{7}$/.test(digitaxClassCode) : /^[1-9]\d{7}$/.test(kraClassCode);
  if (!validClassCode) throw new IntegrationError('Set an 8-digit UNSPSC-based DigiTax item class code before registration.', undefined, undefined, false);
  const rate = product.taxRateBp ?? 1600;
  const taxCode = digitaxTaxType(rate, product.etims?.taxTyCd);
  const qtyUnit = String(product.etims?.qtyUnitCd || UNIT[product.baseUnit] || '');
  const packageUnit = String(product.etims?.pkgUnitCd || 'NT');
  const originNation = String(product.etims?.originNationCd || 'KE').toUpperCase();
  if (!/^[A-Z]{2}$/.test(originNation)) throw new IntegrationError('Set a valid two-letter country of origin for this DigiTax item.', undefined, undefined, false);
  if (!/^[A-Z0-9]{1,5}$/.test(qtyUnit)) throw new IntegrationError('Map this product base unit to a DigiTax quantity unit before registration.', undefined, undefined, false);
  if (!/^[A-Z0-9]{1,5}$/.test(packageUnit)) throw new IntegrationError('Map this product package to a DigiTax package unit before registration.', undefined, undefined, false);
  const itemType = String(product.etims?.itemTyCd || (product.trackStock ? '2' : '3'));
  if (!['1', '2', '3'].includes(itemType)) throw new IntegrationError('DigiTax item type must be 1 (raw material), 2 (finished product), or 3 (service).', undefined, undefined, false);
  const barcode = String(product._id);
  const client = digitaxClientForConfig(cfg);
  const callbackUrl = await digitaxCallbackUrl(cfg);
  const itemBody = {
    // DigiTax's Kenya API decodes both codes as strings. Sending numbers makes item registration fail with HTTP 400.
    item_class_code: classCode, item_type_code: itemType, item_name: String(product.name).slice(0, 200), origin_nation_code: originNation,
    package_unit_code: packageUnit, quantity_unit_code: qtyUnit, tax_type_code: taxCode,
    default_unit_price: r2(Number(product.prices?.retail ?? 0)), item_bar_code: barcode,
    ...(product.trackStock ? { stock_quantity: await productStock(product, cfg) } : {}),
    ...(callbackUrl ? { callback_url: callbackUrl + '?productId=' + encodeURIComponent(barcode) } : {}),
  };
  const mappings = Array.isArray(product.etims?.digitaxItems) ? product.etims.digitaxItems : [];
  const mapping = mappings.find((m: any) => String(m.configId) === String(cfg._id));
  let remote: DigitaxRecord | null = null;
  if (mapping?.itemId && !options.refreshByBarcode) {
    try { remote = await client.getItem(String(mapping.itemId)); }
    catch (err: any) { if (Number(err?.status) !== 404) throw err; }
  }
  if (!remote) remote = await client.findItemByBarcode(barcode);
  if (!remote && mapping?.itemId) throw new IntegrationError('The saved DigiTax item ID is no longer visible and barcode lookup found no match. AfeyPOS will not create a duplicate; reconcile the item in DigiTax before changing this mapping.', undefined, undefined, true);
  if (!remote && mapping?.creationMayHaveReached) throw new IntegrationError('A DigiTax item creation may already have reached the queue, but the item is not visible yet. AfeyPOS will not create a duplicate; retry item lookup or reconcile in DigiTax.', undefined, undefined, true);
  if (!remote) {
    await saveItemMapping(product, cfg, { id: '', barcode, status: 'PENDING', response: { message: 'Item create request is about to be sent' }, creationMayHaveReached: true });
    try { remote = await client.createItem(itemBody); }
    catch (err: any) {
      const status = Number(err?.status ?? 0);
      if (err?.fiscal === 'disconnected' || (status >= 400 && status < 500 && status !== 409 && status !== 429)) {
        await saveItemMapping(product, cfg, { id: '', barcode, status: 'FAILED', response: { message: String(err?.message ?? err) }, creationMayHaveReached: false });
      }
      throw err;
    }
  }
  if (!remote) throw new IntegrationError('DigiTax returned an empty item response; registration needs reconciliation.', undefined, undefined, true);
  // Sales require DigiTax's catalog ID. `item_id` may be a different identifier (for example, a KRA item ID),
  // so never use it as a fallback for the DigiTax record ID.
  const itemId = String(remote.id ?? remote.digitax_id ?? '');
  if (!itemId) throw new IntegrationError('DigiTax returned an item without its DigiTax record ID. Reconcile the item in DigiTax before submitting this sale.', undefined, remote, true);
  const remoteStatus = digitaxStatus(remote);
  const code = String(remote.etims_item_code ?? remote.item_code ?? mapping?.etimsItemCode ?? '');
  await saveItemMapping(product, cfg, { id: itemId, code: code || undefined, status: remoteStatus, response: remote });
  if (remoteStatus === 'FAILED') throw new IntegrationError(String(remote.kra_response_message ?? remote.message ?? 'DigiTax item registration failed; correct the item and retry.'), undefined, remote, false);
  if (remoteStatus === 'SUBMITTED') throw new IntegrationError('DigiTax item was submitted without final eTIMS data; contact DigiTax before using it on invoices.', undefined, remote, false);
  if (!code) throw new IntegrationError('DigiTax item is still waiting for KRA eTIMS synchronization; AfeyPOS will retry item status before submitting the sale.', undefined, remote, true);
  if (remoteStatus === 'COMPLETED' || remote.etims_item_code) {
    const values = { item_name: itemBody.item_name, item_class_code: itemBody.item_class_code, item_type_code: itemBody.item_type_code, package_unit_code: itemBody.package_unit_code, quantity_unit_code: itemBody.quantity_unit_code, tax_type_code: itemBody.tax_type_code, default_unit_price: itemBody.default_unit_price };
    const changed = String(remote.item_name ?? '') !== values.item_name || String(remote.item_class_code ?? '') !== String(values.item_class_code) || String(remote.item_type_code ?? '') !== String(values.item_type_code) || String(remote.package_unit_code ?? '') !== values.package_unit_code || String(remote.quantity_unit_code ?? '') !== values.quantity_unit_code || String(remote.tax_type_code ?? '') !== values.tax_type_code || Number(remote.default_unit_price ?? -1) !== values.default_unit_price;
    const finalRemote = changed && mapping?.itemId ? await client.updateItem(itemId, values) : remote;
    const finalCode = String(finalRemote.etims_item_code ?? code);
    await saveItemMapping(product, cfg, { id: itemId, code: finalCode, status: 'COMPLETED', response: finalRemote });
    return { itemId, etimsItemCode: finalCode };
  }
  throw new IntegrationError('DigiTax has not returned an eTIMS item code yet; registration remains pending.', undefined, remote, true);
}

function paymentType(payments: any[]): string {
  const codes: Record<string, string> = { cash: '01', credit: '02', bank: '04', card: '05', mpesa: '06', gateway: '06', loyalty: '07', voucher: '07', other: '07' };
  const unique = [...new Set((payments ?? []).map((p) => codes[String(p.method)] ?? '07'))];
  if (unique.length === 1) return unique[0]!;
  if (unique.length === 2 && unique.includes('01') && unique.includes('02')) return '03';
  return '07';
}

async function digitaxItems(lines: any[], cfg: Cfg, documentId: string, getAmounts: (line: any) => { qty: number; totalCents: number; taxCents: number; discountCents: number; rateBp: number }, options: { refreshItemIds?: boolean } = {}) {
  const productIds = lines.map((l) => l.productId).filter(Boolean);
  const products = new Map((await Product.find({ _id: { $in: productIds } }).lean()).map((p: any) => [String(p._id), p]));
  const items: DigitaxRecord[] = [];
  let allExempt = true;
  for (const line of lines) {
    const product: any = products.get(String(line.productId));
    if (!product) throw new IntegrationError('A sale product was removed before DigiTax submission; contact an administrator.', undefined, undefined, false);
    if (product.etims?.doNotSend) throw new IntegrationError(`Product ${product.name} is excluded from eTIMS. DigiTax invoice lines cannot be omitted; map it to the correct KRA tax type or resolve the exclusion before submission.`, undefined, undefined, false);
    const mapped = await ensureDigitaxItem(product, cfg, { refreshByBarcode: options.refreshItemIds });
    const amounts = getAmounts(line);
    const code = digitaxTaxType(amounts.rateBp, product.etims?.taxTyCd);
    if (code !== 'A') allExempt = false;
    const qty = Math.abs(amounts.qty);
    if (!Number.isFinite(qty) || qty <= 0) throw new IntegrationError('DigiTax sale item quantity must be greater than zero.', undefined, undefined, false);
    const total = Math.abs(amounts.totalCents);
    const discount = Math.abs(amounts.discountCents);
    const preDiscount = total + discount;
    const sourceLineId = String(line._id ?? line.lineId ?? '');
    if (!sourceLineId) throw new IntegrationError('A sale line has no ID for DigiTax submission.', undefined, undefined, false);
    items.push({
      id: `${documentId}:${sourceLineId}`, item_id: mapped.itemId, quantity: qty, unit_price: r2(preDiscount / qty), total_amount: r2(total),
      taxable_amount: r2(total - Math.abs(amounts.taxCents)), tax_amount: r2(Math.abs(amounts.taxCents)),
      tax_rate: TAX_RATE[code], tax_type_code: code, discount_rate: preDiscount ? Math.round((discount / preDiscount) * 10000) / 100 : 0,
      discount_amount: r2(discount), etims_item_code: mapped.etimsItemCode, is_stockable: Boolean(product.trackStock),
    });
  }
  if (!items.length) throw new IntegrationError('No items remain for eTIMS after applying product exclusions.', undefined, undefined, false);
  return { items, allExempt };
}

async function customerFields(customerId: unknown) {
  if (!customerId) return {};
  const c: any = await Customer.findById(customerId, { name: 1, taxPin: 1 }).lean();
  if (!c) return {};
  const customerPin = String(c.taxPin ?? '').trim().toUpperCase();
  return { ...(customerPin ? { customer_tin: customerPin } : {}), ...(c.name ? { customer_name: String(c.name).slice(0, 200) } : {}) };
}

export async function buildDigitaxSalePayload(sale: any, cfg: Cfg, traderInvoiceNumber: string, options: { refreshItemIds?: boolean } = {}) {
  const { items, allExempt } = await digitaxItems(sale.lines ?? [], cfg, String(sale._id ?? traderInvoiceNumber), (l) => ({
    qty: Number(l.qty ?? 0), totalCents: Number(l.totalCents ?? 0), taxCents: Number(l.taxCents ?? 0),
    discountCents: Number(l.discountCents ?? 0) + Number(l.cartDiscountCents ?? 0), rateBp: Number(l.taxRateBp ?? 0),
  }), options);
  const callbackUrl = await digitaxCallbackUrl(cfg);
  return {
    sale_date: digitaxDate(new Date(sale.completedAt ?? sale.createdAt ?? new Date())),
    trader_invoice_number: traderInvoiceNumber, payment_type_code: paymentType(sale.payments), invoice_status_code: '01',
    ...(allExempt ? { is_tax_exempt: true } : {}), ...(await customerFields(sale.customerId)), items,
    ...(callbackUrl ? { callback_url: callbackUrl } : {}),
  };
}

export async function buildDigitaxCreditNotePayload(ret: any, cfg: Cfg, traderInvoiceNumber: string, original: any) {
  const sale = await Sale.findById(ret.saleId).lean();
  const byLine = new Map((sale?.lines ?? []).map((l: any) => [String(l._id), l]));
  const originalSaleId = String(original?.etims?.digitaxId ?? '');
  if (!originalSaleId || original.etims?.digitaxStatus !== 'COMPLETED') throw new IntegrationError('DigiTax credit notes can only reference a confirmed original DigiTax sale.', undefined, undefined, false);
  const { items } = await digitaxItems(ret.lines ?? [], cfg, String(ret._id ?? traderInvoiceNumber), (l) => {
    const source: any = byLine.get(String(l.lineId));
    return { qty: Number(l.qty ?? 0), totalCents: Number(l.refundCents ?? 0), taxCents: Number(l.taxCents ?? 0), discountCents: 0, rateBp: Number(source?.taxRateBp ?? 0) };
  });
  const callbackUrl = await digitaxCallbackUrl(cfg);
  return {
    return_date: digitaxDate(new Date(ret.createdAt ?? new Date())), sale_id: originalSaleId, trader_invoice_number: traderInvoiceNumber,
    items, ...(callbackUrl ? { callback_url: callbackUrl } : {}),
  };
}
