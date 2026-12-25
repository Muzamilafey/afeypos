/** Translate the POS sale/return into the separate vendor-neutral TIMS control-unit invoice. */
import { Customer, Product, Sale, Tenant, User } from '../../models/index.js';
import { runAsPlatform } from '../../lib/context.js';
import { IntegrationError } from '../http.js';
import type { EtrInvoice } from '../etims/etr.js';

/** Product tax treatment is retained to distinguish zero-rated, exempt and other 0% lines. */
const KNOWN_TAX_CODES = new Set(['A', 'B', 'C', 'D', 'E']);
/** Values stored by the old TIMS product selector; translate them without rewriting historical product records. */
const LEGACY_TIMS_TO_KRA: Record<string, string> = { A: 'B', B: 'E', C: 'C', D: 'D', E: 'A' };
const LEGACY_TIMS_RATE: Record<string, number | null> = { A: 1600, B: 800, C: 0, D: 0, E: 0 };
const PAYMENT: Record<string, string> = { cash: 'cash', credit: 'credit', bank: 'bank', card: 'card', cheque: 'cheque', mpesa: 'mobile_money', gateway: 'mobile_money', loyalty: 'other', voucher: 'other', other: 'other', credit_note: 'credit' };
const money = (cents: number) => Math.round(cents) / 100;

function taxCode(product: any, rateBp: number) {
  const productName = product?.name ?? 'this item';
  const kraCode = String(product?.etims?.taxTyCd ?? '').trim().toUpperCase();
  if (kraCode) {
    if (KNOWN_TAX_CODES.has(kraCode)) return kraCode;
    throw new IntegrationError(`Unknown product tax treatment ${kraCode} on ${productName}. Choose a valid product tax category before sending it to the G03.`, undefined, undefined, false);
  }

  const legacy = String(product?.tims?.taxCode ?? '').trim().toUpperCase();
  if (legacy) {
    const converted = LEGACY_TIMS_TO_KRA[legacy];
    if (converted && LEGACY_TIMS_RATE[legacy] !== null) return converted;
    throw new IntegrationError(`Unknown legacy product tax treatment ${legacy} on ${productName}; set a supported product tax category.`, undefined, undefined, false);
  }

  if (rateBp === 1600) return 'B';
  if (rateBp === 800) return 'E';
  if (rateBp > 0 && rateBp <= 10000) return 'D';
  if (rateBp === 0) {
    throw new IntegrationError(`Set the KRA tax type for ${productName} (exempt, zero-rated or non-VAT) before sending it to the control unit.`, undefined, undefined, false);
  }
  throw new IntegrationError(`Set a valid product VAT percentage for ${productName}.`, undefined, undefined, false);
}

function taxRows(lines: EtrInvoice['items']) {
  const by = new Map<string, { code: string; rate: number; taxable: number; tax: number }>();
  for (const line of lines) {
    const key = `${line.taxCode}:${line.taxRate.toFixed(2)}`;
    const row = by.get(key) ?? { code: line.taxCode, rate: line.taxRate, taxable: 0, tax: 0 };
    row.taxable += line.total - line.taxAmount;
    row.tax += line.taxAmount;
    by.set(key, row);
  }
  return [...by.values()].map((row) => ({ ...row, taxable: Math.round(row.taxable * 100) / 100, tax: Math.round(row.tax * 100) / 100 }));
}

async function parties(cashierId: unknown, customerId: unknown) {
  const [cashier, customer, tenant] = await Promise.all([
    cashierId ? User.findById(cashierId, { name: 1 }).lean() : null,
    customerId ? Customer.findById(customerId, { name: 1, kind: 1, phone: 1, taxPin: 1 }).lean() : null,
    runAsPlatform(() => Tenant.findOne({}, { name: 1, settings: 1 }).lean()),
  ]);
  const walkIn = !customer || customer.kind === 'walk_in';
  return {
    cashier: cashier?.name ?? 'POS',
    seller: { name: tenant?.name ?? undefined, pin: tenant?.settings?.taxPin ?? undefined },
    buyer: { pin: walkIn ? null : customer?.taxPin ?? null, name: walkIn ? null : customer?.name ?? null, phone: walkIn ? null : customer?.phone ?? null },
  };
}

async function invoiceItems(lines: any[]) {
  const ids = [...new Set(lines.map((line) => String(line.productId)).filter(Boolean))];
  const products = new Map((await Product.find({ _id: { $in: ids } }).lean()).map((product: any) => [String(product._id), product]));
  const output: EtrInvoice['items'] = [];
  for (const line of lines) {
    const product: any = products.get(String(line.productId));
    // The product exclusion applies across TIMS, OSCU, VSCU and DigiTax.
    if (product?.fiscal?.doNotSend || product?.etims?.doNotSend) continue;
    const quantity = Math.abs(Number(line.qty ?? 0));
    if (!Number.isFinite(quantity) || quantity <= 0) throw new IntegrationError('TIMS invoice has an invalid item quantity.', undefined, undefined, false);
    const totalCents = Math.abs(Number(line.totalCents ?? line.refundCents ?? 0));
    const taxCents = Math.abs(Number(line.taxCents ?? 0));
    const discountCents = Math.abs(Number(line.discountCents ?? 0) + Number(line.cartDiscountCents ?? 0));
    const rateBp = Number(line.taxRateBp ?? 0);
    const code = taxCode(product, rateBp);
    const total = money(totalCents);
    output.push({
      name: String(line.name ?? product?.name ?? 'Item').slice(0, 200),
      code: String(product?.plu ?? product?.sku ?? product?._id ?? `ITEM-${output.length + 1}`).slice(0, 40),
      barcode: product?.barcodes?.[0]?.code ?? null,
      ...(product?.tims?.hsCode ? { hsCode: String(product.tims.hsCode).slice(0, 20) } : {}),
      ...(product?.tims?.hsName ? { hsName: String(product.tims.hsName).slice(0, 20) } : {}),
      quantity,
      unit: String(product?.baseUnit ?? 'pc').slice(0, 12),
      unitPrice: money(totalCents + discountCents) / quantity,
      discount: money(discountCents),
      total,
      taxCode: code,
      // The G03 class is selected from the exact rate stored on the product/sale line.
      taxRate: rateBp / 100,
      taxAmount: money(taxCents),
    });
  }
  return output;
}

export async function serializeTimsSale(sale: any, sequence: number): Promise<EtrInvoice> {
  const items = await invoiceItems(sale.lines ?? []);
  if (!items.length) throw new IntegrationError('There are no TIMS-eligible lines on this sale.', undefined, undefined, false);
  const h = await parties(sale.cashierId, sale.customerId);
  const payment = [...(sale.payments ?? [])].sort((a: any, b: any) => Number(b.amountCents) - Number(a.amountCents))[0];
  const payments = (sale.payments ?? []).filter((p: any) => Number(p.amountCents) > 0).map((p: any) => ({
    type: PAYMENT[p.method] ?? 'other', amount: money(Number(p.amountCents)),
  }));
  const byTax = taxRows(items);
  const taxable = items.reduce((sum, item) => sum + item.total - item.taxAmount, 0);
  const tax = items.reduce((sum, item) => sum + item.taxAmount, 0);
  const total = items.reduce((sum, item) => sum + item.total, 0);
  return {
    type: 'sale', invoiceNumber: String(sale.number), sequence,
    dateTime: new Date(sale.completedAt ?? sale.createdAt ?? Date.now()).toISOString(),
    seller: h.seller, buyer: h.buyer, cashier: h.cashier, payment: PAYMENT[payment?.method] ?? 'other', payments, items,
    totals: { taxable: money(Math.round(taxable * 100)), tax: money(Math.round(tax * 100)), total: money(Math.round(total * 100)), byTax },
  };
}

export async function serializeTimsCreditNote(ret: any, sequence: number, original?: any): Promise<EtrInvoice> {
  const source = original ?? await Sale.findById(ret.saleId).lean();
  const originalCuInvoiceNo = String(source?.tims?.cuInvoiceNo ?? '').trim();
  if (source?.tims?.status !== 'signed' || !/^[A-Z0-9-]{4,80}$/i.test(originalCuInvoiceNo)) {
    throw new IntegrationError('The original TIMS sale must have a confirmed CU invoice number before its credit note can be sent.', undefined, undefined, false);
  }
  const sourceLines = new Map((source?.lines ?? []).map((line: any) => [String(line._id), line]));
  const normalized = (ret.lines ?? []).map((line: any) => {
    const originalLine: any = sourceLines.get(String(line.lineId)) ?? {};
    return { ...line, totalCents: line.refundCents, taxRateBp: originalLine.taxRateBp, discountCents: 0, cartDiscountCents: 0 };
  });
  const items = await invoiceItems(normalized);
  if (!items.length) throw new IntegrationError('There are no TIMS-eligible lines on this credit note.', undefined, undefined, false);
  const h = await parties(ret.processedBy, ret.customerId);
  const byTax = taxRows(items);
  const taxable = items.reduce((sum, item) => sum + item.total - item.taxAmount, 0);
  const tax = items.reduce((sum, item) => sum + item.taxAmount, 0);
  const total = items.reduce((sum, item) => sum + item.total, 0);
  return {
    type: 'credit_note', invoiceNumber: String(ret.number), relevantInvoiceNumber: originalCuInvoiceNo,
    originalReceipt: String(source?.number ?? ''), sequence,
    dateTime: new Date(ret.createdAt ?? Date.now()).toISOString(), seller: h.seller, buyer: h.buyer, cashier: h.cashier,
    payment: PAYMENT[ret.refundMethod] ?? 'cash', payments: [{ type: PAYMENT[ret.refundMethod] ?? 'cash', amount: money(Math.round(total * 100)) }], items,
    totals: { taxable: money(Math.round(taxable * 100)), tax: money(Math.round(tax * 100)), total: money(Math.round(total * 100)), byTax },
  };
}
