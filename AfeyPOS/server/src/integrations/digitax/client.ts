/** DigiTax Kenya eTIMS OSCU API client (X-API-Key; fixed documented API host). */
import { httpJson, IntegrationError } from '../http.js';
import { classifyTransportError, FiscalUncertainError } from '../fiscal/adapter.js';

export const DIGITAX_API_BASE = 'https://api.digitax.tech/ke/v2';
export type DigitaxRecord = Record<string, any>;
const dataOf = (body: any): any => body?.data ?? body;
const rowsOf = (body: any): DigitaxRecord[] => { const d = dataOf(body); return Array.isArray(d) ? d : Array.isArray(d?.data) ? d.data : Array.isArray(d?.items) ? d.items : []; };
const idOf = (r: any) => String(r?.id ?? r?.digitax_id ?? r?.sale_id ?? r?.item_id ?? '');
const traderOf = (r: any) => String(r?.trader_invoice_number ?? '');
const statusOf = (r: any) => String(r?.status ?? r?.queue_status ?? '').toUpperCase();

export class DigitaxClient {
  constructor(private readonly apiKey: string) {
    if (!apiKey.trim()) throw new IntegrationError('DigiTax X-API-Key is required', undefined, undefined, false);
  }
  private async request<T = any>(path: string, init: RequestInit = {}, timeoutMs = 15_000): Promise<T> {
    return httpJson<T>(DIGITAX_API_BASE + path, { ...init, headers: { accept: 'application/json', ...(init.body ? { 'content-type': 'application/json' } : {}), 'X-API-Key': this.apiKey, ...init.headers }, timeoutMs } as any);
  }
  async getEtimsInfo() { return dataOf(await this.request('/etims-info')); }
  async getBranches() { return rowsOf(await this.request('/branches')); }
  async listItemsPage(after?: string) { const q = new URLSearchParams({ page_size: '20' }); if (after) q.set('after', after); return this.request('/items?' + q); }
  async findItemByBarcode(barcode: string): Promise<DigitaxRecord | null> {
    let after: string | undefined;
    for (let page = 0; page < 100; page++) {
      const body: any = await this.listItemsPage(after); const rows = rowsOf(body);
      const hit = rows.find((r) => String(r.item_bar_code ?? '') === barcode); if (hit) return hit;
      const pagination = dataOf(body)?.pagination ?? body?.pagination; const next = pagination?.next ?? pagination?.next_cursor ?? pagination?.nextCursor;
      if (typeof next === 'string' && next) { after = next; continue; }
      if (rows.length < 20) return null;
      const nextId = idOf(rows.at(-1)); if (!nextId || nextId === after) throw new IntegrationError('DigiTax item pagination did not advance; registration needs reconciliation', undefined, body, true); after = nextId;
    }
    throw new IntegrationError('DigiTax item list exceeded 2,000 records; refusing a duplicate registration', undefined, undefined, true);
  }
  async createItem(item: DigitaxRecord): Promise<DigitaxRecord> {
    try { return dataOf(await this.request('/items', { method: 'POST', body: JSON.stringify(item) })); }
    catch (err: any) { const status = Number(err?.status ?? 0); if (status === 409 || status === 429 || status >= 500) throw new FiscalUncertainError('DigiTax item creation may have reached its queue; reconcile by AfeyPOS item ID before retrying', err?.body); throw classifyTransportError(err, 'DigiTax item creation'); }
  }
  async getItem(id: string) { return dataOf(await this.request('/items/' + encodeURIComponent(id))); }
  async updateItem(id: string, item: DigitaxRecord) { return dataOf(await this.request('/items/' + encodeURIComponent(id), { method: 'PUT', body: JSON.stringify(item) })); }
  async createSale(sale: DigitaxRecord): Promise<DigitaxRecord> {
    try { return dataOf(await this.request('/sales', { method: 'POST', body: JSON.stringify(sale) })); }
    catch (err: any) { const status = Number(err?.status ?? 0); if (status === 409 || status === 429 || status >= 500) throw new FiscalUncertainError('DigiTax sale creation may have reached its queue; check its trader invoice number before any resend', err?.body); throw classifyTransportError(err, 'DigiTax sale creation'); }
  }
  async createCreditNote(note: DigitaxRecord): Promise<DigitaxRecord> {
    try { return dataOf(await this.request('/reverse-credit-notes', { method: 'POST', body: JSON.stringify(note) })); }
    catch (err: any) { const status = Number(err?.status ?? 0); if (status === 409 || status === 429 || status >= 500) throw new FiscalUncertainError('DigiTax credit note may have reached its queue; reconcile by trader invoice number before any resend', err?.body); throw classifyTransportError(err, 'DigiTax credit note'); }
  }
  async getSale(id: string) { return dataOf(await this.request('/sales/' + encodeURIComponent(id))); }
  private async listByTrader(path: '/sales' | '/reverse-credit-notes', traderInvoiceNumber: string, at?: Date): Promise<DigitaxRecord | null> {
    const date = at ? digitaxDate(at) : undefined; let after: string | undefined;
    for (let page = 0; page < 100; page++) {
      const q = new URLSearchParams({ page_size: '20' }); if (after) q.set('after', after);
      if (path === '/sales' && date) { const day = new Date(date + 'T00:00:00Z'); q.set('start_date', new Date(day.getTime() - 2 * 86400000).toISOString().slice(0, 10)); q.set('end_date', new Date(day.getTime() + 2 * 86400000).toISOString().slice(0, 10)); }
      const body: any = await this.request(path + '?' + q); const rows = rowsOf(body);
      const hit = rows.find((r) => traderOf(r) === traderInvoiceNumber); if (hit) return hit;
      const pagination = dataOf(body)?.pagination ?? body?.pagination; const next = pagination?.next ?? pagination?.next_cursor ?? pagination?.nextCursor;
      if (typeof next === 'string' && next) { after = next; continue; }
      if (rows.length < 20) return null;
      const nextId = idOf(rows.at(-1)); if (!nextId || nextId === after) throw new IntegrationError('DigiTax reconciliation pagination did not advance; refusing resend', undefined, body, true); after = nextId;
    }
    throw new IntegrationError('DigiTax reconciliation exceeded 2,000 records; invoice must remain under review', undefined, undefined, true);
  }
  async findSaleByTrader(traderInvoiceNumber: string, at?: Date) { return this.listByTrader('/sales', traderInvoiceNumber, at); }
  async findCreditNoteByTrader(traderInvoiceNumber: string) { return this.listByTrader('/reverse-credit-notes', traderInvoiceNumber); }
  async findItemForSale(id: string, originalSaleId?: string): Promise<DigitaxRecord | null> {
    if (!originalSaleId) return this.getSale(id);
    const sale = await this.getSale(originalSaleId); const list = Array.isArray(sale?.credit_notes) ? sale.credit_notes : Array.isArray(sale?.creditNotes) ? sale.creditNotes : [];
    return list.find((r: any) => idOf(r) === id || traderOf(r) === id) ?? null;
  }
}

export function digitaxDate(at: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at);
  const get = (k: string) => parts.find((p) => p.type === k)?.value ?? '';
  return get('year') + '-' + get('month') + '-' + get('day');
}
export function digitaxOfflineUrl(businessId: string | undefined, traderInvoiceNumber: string): string | undefined {
  if (!businessId || !/^[A-Za-z0-9._,-]{1,50}$/.test(traderInvoiceNumber)) return undefined;
  return 'https://receipt.dg.tax/r/' + encodeURIComponent(businessId) + '/' + traderInvoiceNumber;
}
export function digitaxStatus(record: DigitaxRecord): 'PENDING' | 'FAILED' | 'SUBMITTED' | 'COMPLETED' | 'UNKNOWN' {
  const status = statusOf(record); if (status === 'PENDING' || status === 'QUEUED') return 'PENDING';
  if (status === 'FAILED' || status === 'REJECTED') return 'FAILED'; if (status === 'SUBMITTED') return 'SUBMITTED';
  if (status === 'COMPLETED' || status === 'SUCCESS') return 'COMPLETED'; return 'UNKNOWN';
}
export function digitaxCompletedSignature(record: DigitaxRecord) {
  const invoice = record?.invoice_number; const signature = record?.receipt_signature; const internalData = record?.internal_data; const etimsUrl = record?.etims_url;
  if (digitaxStatus(record) !== 'COMPLETED' || invoice == null || !signature || !internalData || !etimsUrl) return null;
  return { invoiceNumber: String(invoice), receiptNumber: record.receipt_number == null ? undefined : Number(record.receipt_number), serialNumber: record.serial_number == null ? undefined : String(record.serial_number), signature: String(signature), internalData: String(internalData), etimsUrl: String(etimsUrl), offlineUrl: record.offline_url ? String(record.offline_url) : undefined, date: String(record.date ?? ''), time: String(record.time ?? ''), digitaxId: idOf(record), traderInvoiceNumber: traderOf(record) };
}
