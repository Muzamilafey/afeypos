/**
 * Sale receipts and credit-note slips in three formats from one model: plain text (SMS/email, thermal fallback),
 * ESC/POS for thermal printers and HTML for browser printing. The layout follows Settings > Receipts
 * (template, paper width, what to show, extra fields); see RECEIPT_DEFAULTS in the shared package.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { code128Svg, formatMoney, mergeReceipt, paymentProviderLabel, RECEIPT_WIDTH_CHARS, type ReceiptSettings } from '@afeypos/shared';
import qrcode from 'qrcode-generator';
import { Branch, Customer, Till, User } from '../../models/index.js';
import { tenantFilePath } from '../files/routes.js';
import { EscPosBuilder } from './escpos.js';

interface ReceiptTenant {
  _id?: unknown;
  name: string;
  settings?: { currency?: string; receiptHeader?: string | null; receiptFooter?: string | null; taxPin?: string | null; timezone?: string; locale?: string; tagline?: string | null; logoFileId?: string | null; simulatorReceiptQrFileId?: string | null; simulatorReceiptSerialNumber?: string | null; receipt?: unknown } | null;
  contact?: { phone?: string | null; address?: string | null; email?: string | null } | null;
}
interface ReceiptSale {
  number: string;
  completedAt: Date | string;
  lines: { name?: string | null; sku?: string | null; qty?: number | null; unitCode?: string | null; unitPriceCents?: number | null; listPriceCents?: number | null; totalCents?: number | null; discountCents?: number | null; cartDiscountCents?: number | null; taxRateBp?: number | null; taxTyCd?: string | null; taxCents?: number | null; serials?: string[] | null }[];
  grossCents?: number | null;
  discountCents?: number | null;
  taxCents?: number | null;
  roundingCents?: number | null;
  totalCents: number;
  payments: { method: string; provider?: string | null; amountCents: number; reference?: string | null; tenderedCents?: number | null; changeCents?: number | null }[];
  changeCents?: number | null;
  creditCents?: number | null;
  status?: string;
  loyalty?: { earned?: number | null; redeemed?: number | null } | null;
  etims?: { status?: string | null; simulated?: boolean | null; invcNo?: number | null; rcptNo?: number | null; totRcptNo?: number | null; intrlData?: string | null; rcptSign?: string | null; sdcId?: string | null; mrcNo?: string | null; sdcDateTime?: string | null; qrUrl?: string | null; device?: string | null; cuInvoiceNo?: string | null; cuSerial?: string | null; traderInvoiceNumber?: string | null; digitaxInvoiceNo?: string | null; digitaxSerialNo?: string | null; digitaxDate?: string | null; digitaxTime?: string | null; digitaxOfflineUrl?: string | null; digitaxId?: string | null } | null;
  tims?: { status?: string | null; simulated?: boolean | null; invcNo?: number | null; rcptNo?: number | null; intrlData?: string | null; rcptSign?: string | null; cuInvoiceNo?: string | null; cuSerial?: string | null; fiscalDateTime?: string | null; qrUrl?: string | null } | null;
}

export interface ReceiptOptions {
  /** Characters per line; defaults to the paper width in the receipt settings. */
  width?: number;
  cashierName?: string;
  tillName?: string;
  branchName?: string;
  customer?: { name: string; phone?: string | null; points?: number | null; balanceCents?: number | null } | null;
  /** data: URI of the business logo (HTML only). */
  logoDataUri?: string | null;
  /** PNG data URI of the admin-uploaded simulated QR; used only on simulated eTIMS receipts. */
  simulatorQrDataUri?: string | null;
  /** Unsaved settings (the Settings > Receipts preview). */
  settings?: ReceiptSettings;
  reprint?: boolean;
  openDrawer?: boolean;
}

/** "20261025143000" -> "25/10/2026 14:30:00" */
const etimsTime = (s?: string | null) => (s && /^\d{14}$/.test(s) ? `${s.slice(6, 8)}/${s.slice(4, 6)}/${s.slice(0, 4)} ${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}` : (s ?? ''));

/** Customer-facing receipt number; keep new invoice-style numbers intact and shorten legacy receipt IDs. */
export function receiptDisplayNumber(number: string): string {
  if (/^[A-Z]{2,8}\/\d+\/\d{4}\/\d{6}$/i.test(String(number))) return String(number).toUpperCase();
  const sequence = String(number).match(/(?:^|-)(\d+)$/)?.[1];
  return sequence ? sequence.replace(/^0+(?=\d)/, '') : number;
}

function wrapText(text: string, width: number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      if (word.length > width) {
        if (line) out.push(line);
        for (let i = 0; i < word.length; i += width) out.push(word.slice(i, i + width));
        line = '';
        continue;
      }
      if ((line ? line.length + 1 : 0) + word.length > width) {
        out.push(line);
        line = word;
      } else line = line ? `${line} ${word}` : word;
    }
    out.push(line);
  }
  return out;
}

/** KRA eTIMS details are printed only after the invoice has been signed. */
export function etimsLines(sale: ReceiptSale, width: number, simulatorSerialNumber?: string | null): string[] {
  const e = sale.etims;
  if (!e) return [];
  const wrap = (label: string, v: string) => {
    const out: string[] = [];
    let rest = `${label}${v}`;
    while (rest.length > width) {
      out.push(rest.slice(0, width));
      rest = rest.slice(width);
    }
    out.push(rest);
    return out;
  };
  if (e.device === 'digitax' && e.status !== 'signed') {
    return wrap('Trader invoice: ', e.traderInvoiceNumber ?? '');
  }
  if (e.device === 'digitax') {
    return [
      '',
      '-'.repeat(width),
      pad('CU INFO', 'SIGNED', width),
      '-'.repeat(width),
      pad('Invoice No.:', e.digitaxInvoiceNo ?? '', width),
      ...(e.rcptNo != null ? [pad('Receipt No.:', String(e.rcptNo), width)] : []),
      pad('Control Unit:', e.digitaxSerialNo ?? '', width),
      pad('Date:', [e.digitaxDate, e.digitaxTime].filter(Boolean).join(' '), width),
      'Internal Data:',
      ...wrapText(e.intrlData ?? '', Math.max(1, width - 2)).map((line) => `  ${line}`),
      'Receipt Signature:',
      ...wrapText(e.rcptSign ?? '', Math.max(1, width - 2)).map((line) => `  ${line}`),
      '-'.repeat(width),
    ];
  }
  if (e.status !== 'signed') return [];
  if (e.simulated) {
    return [
      '',
      'Control Unit Info',
      ...wrap(' Serial No.: ', simulatorSerialNumber?.trim() || e.sdcId || ''),
      ...wrap(' Invoice No.: ', String(e.invcNo ?? '')),
      // ...wrap(' Receipt No.: ', String(e.rcptNo ?? '')),
      ...wrap(' signature: ', e.rcptSign ?? ''),
      ...(e.sdcDateTime ? [pad(' date', etimsTime(e.sdcDateTime), width)] : []),
    ];
  }
  if (e.device === 'etr') {
    // Signed by the ETR device (TIMS control unit) on the Afey POS computer.
    const when = e.sdcDateTime && !/^\d{14}$/.test(e.sdcDateTime) && !Number.isNaN(Date.parse(e.sdcDateTime))
      ? new Date(e.sdcDateTime).toLocaleString('en-GB', { timeZone: 'Africa/Nairobi', hour12: false })
      : etimsTime(e.sdcDateTime);
    return [
      'CU INFO',
      ...wrap('CU Serial No.: ', e.cuSerial ?? e.sdcId ?? ''),
      ...wrap('CU Invoice No.: ', e.cuInvoiceNo ?? ''),
      ...(when ? [pad('Date', when, width)] : []),
    ];
  }
  return [
    'CU INFO',
    pad('CU Invoice No.', `${e.sdcId ?? ''}/${e.rcptNo ?? ''}`, width),
    pad('SCU ID', e.sdcId ?? '', width),
    pad('MRC No.', e.mrcNo ?? '', width),
    pad('Invoice No.', String(e.invcNo ?? ''), width),
    pad('Date', etimsTime(e.sdcDateTime), width),
    ...wrap('Internal data: ', e.intrlData ?? ''),
    ...wrap('Receipt signature: ', e.rcptSign ?? ''),
  ];
}

/** TIMS details are printed only after the control unit returned a real CU invoice number. */
export function timsLines(sale: ReceiptSale, width: number): string[] {
  const t = sale.tims;
  if (!t || t.status !== 'signed' || t.simulated) return [];
  return [
    '', '-'.repeat(width), pad('CU INFO', 'SIGNED', width), '-'.repeat(width),
    pad('Invoice No.:', t.cuInvoiceNo ?? '', width),
    ...(t.rcptNo != null && t.rcptNo > 0 ? [pad('Receipt No.:', String(t.rcptNo), width)] : []),
    pad('Control Unit:', t.cuSerial ?? '', width),
    ...(t.fiscalDateTime ? [pad('Date:', etimsTime(t.fiscalDateTime), width)] : []),
    ...(t.intrlData ? ['Internal Data:', ...wrapText(t.intrlData, Math.max(1, width - 2)).map((line) => `  ${line}`)] : []),
    ...(t.rcptSign ? ['Receipt Signature:', ...wrapText(t.rcptSign, Math.max(1, width - 2)).map((line) => `  ${line}`)] : []),
    '-'.repeat(width),
  ];
}

function pad(left: string, right: string, width: number) {
  const space = Math.max(1, width - left.length - right.length);
  if (left.length + right.length + 1 > width) left = left.slice(0, Math.max(1, width - right.length - 2)) + '…';
  return left + ' '.repeat(Math.max(1, Math.min(space, width - left.length - right.length))) + right;
}

const center = (s: string, width: number) => (s.length >= width ? s : ' '.repeat(Math.floor((width - s.length) / 2)) + s);

function money(c: number, currency: string) {
  return formatMoney(c, currency).replace(/\u00a0/g, ' ');
}
const qtyText = (q?: number | null) => String(Math.round((q ?? 0) * 1000) / 1000);
const methodLabel = (p: ReceiptSale['payments'][number]) => (p.method === 'gateway' ? paymentProviderLabel(p.provider) : p.method === 'mpesa' ? 'M-Pesa' : p.method.charAt(0).toUpperCase() + p.method.slice(1));

/** Expose only the subscriber prefix and final three digits on printed and emailed receipts. */
function maskReceiptPhone(phone: string) {
  const raw = phone.trim();
  const digits = raw.replace(/\D/g, '');
  if (!digits) return raw;
  if (digits.length <= 5) return '*'.repeat(digits.length);
  const keepStart = Math.min(digits.startsWith('254') ? 5 : 4, Math.max(1, digits.length - 4));
  const keepEnd = Math.min(3, Math.max(1, digits.length - keepStart - 1));
  return `${raw.startsWith('+') ? '+' : ''}${digits.slice(0, keepStart)} *** ${digits.slice(-keepEnd)}`;
}

/** Everything a receipt shows, already decided by the settings; each format only lays it out. */
interface ReceiptModel {
  s: ReceiptSettings;
  cur: string;
  business: string;
  tagline: string;
  contact: string[];
  header: string;
  title: string;
  banner: string[];
  meta: [string, string][];
  top: [string, string][];
  bottom: [string, string][];
  items: { name: string; sku: string; qty: string; one: boolean; unitPrice: string; total: string; discount: string; serials: string[] }[];
  itemCount: string;
  totals: { label: string; value: string; grand?: boolean }[];
  payments: [string, string][];
  taxSummary: { label: string; code: string; rate: number; taxable: string; tax: string }[];
  savings: string;
  loyalty: [string, string][];
  customerBalance: string;
  qrUrl: string;
  message: string;
  returnPolicy: string;
  footer: string;
  barcode: string;
}

function buildModel(tenant: ReceiptTenant, sale: ReceiptSale, opts: ReceiptOptions): ReceiptModel {
  const s = opts.settings ?? mergeReceipt(tenant.settings?.receipt);
  const cur = tenant.settings?.currency ?? 'KES';
  const m = (c: number) => money(c, cur);
  const when = new Date(sale.completedAt).toLocaleString(tenant.settings?.locale ?? 'en-KE', { timeZone: tenant.settings?.timezone ?? 'Africa/Nairobi', dateStyle: 'medium', timeStyle: 'short' });
  const displayNumber = receiptDisplayNumber(sale.number);
  const meta: [string, string][] = [['Receipt No.', displayNumber], ['Date', when]];
  if (s.show.branch && opts.branchName) meta.push(['Branch', opts.branchName]);
  if (s.show.till && opts.tillName) meta.push(['Till', opts.tillName]);
  if (s.show.cashier && opts.cashierName) meta.push(['Served by', opts.cashierName]);
  if (s.show.customer && opts.customer) meta.push(['Customer', [opts.customer.name, opts.customer.phone ? maskReceiptPhone(opts.customer.phone) : ''].filter(Boolean).join(' · ')]);

  const items = sale.lines.map((l) => ({
    name: l.name ?? '', sku: s.show.sku ? (l.sku ?? '') : '', one: l.qty === 1, qty: `${qtyText(l.qty)}${l.unitCode ? ` ${l.unitCode}` : ''}`,
    unitPrice: m(l.unitPriceCents ?? 0), total: m(l.totalCents ?? 0), discount: l.discountCents ? `-${m(l.discountCents)}` : '', serials: l.serials ?? [],
  }));
  const qtyTotal = sale.lines.reduce((a, l) => a + (l.qty ?? 0), 0);

  const totals: ReceiptModel['totals'] = [];
  const subtotal = sale.grossCents ?? sale.totalCents + (sale.discountCents ?? 0);
  if (sale.discountCents) totals.push({ label: 'Subtotal', value: m(subtotal) }, { label: 'Discounts', value: `-${m(sale.discountCents)}` });
  if (sale.roundingCents) totals.push({ label: 'Rounding', value: `${sale.roundingCents > 0 ? '+' : '-'}${m(Math.abs(sale.roundingCents))}` });
  totals.push({ label: 'TOTAL', value: m(sale.totalCents), grand: true });
  if (sale.taxCents && !s.show.taxSummary) totals.push({ label: 'Incl. VAT', value: m(sale.taxCents) });

  const cashOnly = sale.payments.length > 0 && sale.payments.every((p) => p.method === 'cash');
  const payments: [string, string][] = sale.payments.map((p) => [cashOnly ? 'Tendered' : methodLabel(p) + (p.reference ? ` ${p.reference}` : ''), m(p.tenderedCents ?? p.amountCents)]);
  if (sale.changeCents) payments.push(['CHANGE', m(sale.changeCents)]);
  if (sale.creditCents) payments.push(['On account', m(sale.creditCents)]);

  // VAT summary by rate (prices include tax): taxable amount and tax per rate.
  const byRate = new Map<number, { taxable: number; tax: number; code: string }>();
  for (const l of sale.lines) {
    if (l.taxRateBp == null && !l.taxCents) continue;
    const r = byRate.get(l.taxRateBp ?? 0) ?? { taxable: 0, tax: 0, code: l.taxTyCd ?? '' };
    r.taxable += (l.totalCents ?? 0) - (l.taxCents ?? 0);
    r.tax += l.taxCents ?? 0;
    if (!r.code && l.taxTyCd) r.code = l.taxTyCd;
    byRate.set(l.taxRateBp ?? 0, r);
  }
  const taxSummary = s.show.taxSummary && sale.taxCents
    ? [...byRate.entries()].sort((a, b) => b[0] - a[0]).map(([bp, v]) => ({ label: `VAT ${v.code ? `${v.code} ` : ''}${bp / 100}%`, code: v.code, rate: bp / 100, taxable: m(v.taxable), tax: m(v.tax) }))
    : [];
  if (s.show.taxSummary && sale.taxCents && !taxSummary.length) taxSummary.push({ label: 'VAT', code: '', rate: 0, taxable: m(sale.totalCents - sale.taxCents), tax: m(sale.taxCents) });

  const saved = (sale.discountCents ?? 0) + sale.lines.reduce((a, l) => a + Math.max(0, ((l.listPriceCents ?? l.unitPriceCents ?? 0) - (l.unitPriceCents ?? 0)) * (l.qty ?? 0)), 0);
  const loyalty: [string, string][] = [];
  if (s.show.loyalty && opts.customer && (sale.loyalty?.earned || sale.loyalty?.redeemed || opts.customer.points)) {
    if (sale.loyalty?.earned) loyalty.push(['Points earned', String(sale.loyalty.earned)]);
    if (sale.loyalty?.redeemed) loyalty.push(['Points redeemed', String(sale.loyalty.redeemed)]);
    if (opts.customer.points != null) loyalty.push(['Points balance', String(opts.customer.points)]);
  }
  const custom = (pos: 'top' | 'bottom') => s.customFields.filter((f) => f.position === pos && (f.label || f.value)).map((f): [string, string] => [f.label, f.value]);
  const banner: string[] = [];
  if (sale.etims?.simulated || sale.tims?.simulated) banner.push('');
  if (opts.reprint) banner.push('*** REPRINT ***');
  if (sale.status === 'voided') banner.push('*** VOIDED ***');

  return {
    s, cur,
    business: tenant.name,
    tagline: s.show.tagline ? (tenant.settings?.tagline ?? '') : '',
    contact: [s.show.address ? tenant.contact?.address : null, s.show.phone && tenant.contact?.phone ? `Tel: ${tenant.contact.phone}` : null, s.show.email ? tenant.contact?.email : null, s.show.taxPin && tenant.settings?.taxPin ? `PIN: ${tenant.settings.taxPin}` : null].filter(Boolean) as string[],
    header: tenant.settings?.receiptHeader ?? '',
    title: s.title.trim(),
    banner, meta, top: custom('top'), bottom: custom('bottom'), items,
    itemCount: s.show.itemCount ? `${sale.lines.length} item${sale.lines.length === 1 ? '' : 's'}${qtyTotal !== sale.lines.length ? ` · ${qtyText(qtyTotal)} units` : ''}` : '',
    totals, payments, taxSummary,
    savings: s.show.savings && saved > 0 ? `You saved ${m(saved)} today!` : '',
    loyalty,
    customerBalance: s.show.customer && opts.customer ? m(opts.customer.balanceCents ?? 0) : '',
    qrUrl: sale.tims?.status === 'signed' && !sale.tims.simulated && s.show.qr && sale.tims.qrUrl
      ? sale.tims.qrUrl
      : sale.etims?.device === 'digitax' && sale.etims.status !== 'signed'
      ? (s.show.qr && sale.etims.digitaxOfflineUrl ? sale.etims.digitaxOfflineUrl : '')
      : ((s.show.qr || sale.etims?.simulated) && sale.etims?.status === 'signed' && sale.etims.qrUrl ? sale.etims.qrUrl : ''),
    message: s.message.trim(),
    returnPolicy: s.returnPolicy.trim(),
    footer: tenant.settings?.receiptFooter ?? '',
    barcode: s.show.barcode && /^[\x20-\x7e]+$/.test(displayNumber) ? displayNumber : '',
  };
}

// ---------- text (and thermal) ----------

interface TextLine {
  text: string;
  bold?: boolean;
  big?: boolean;
  center?: boolean;
}

function textLines(model: ReceiptModel, sale: ReceiptSale, width: number, simulatorSerialNumber?: string | null): TextLine[] {
  const { s } = model;
  const compact = s.template === 'compact';
  const rule = s.template === 'elegant' ? center('~ ~ ~ ~ ~ ~ ~ ~', width) : s.template === 'bold' || s.template === 'modern' ? '='.repeat(width) : '-'.repeat(width);
  const out: TextLine[] = [];
  const push = (text: string, o: Omit<TextLine, 'text'> = {}) => out.push({ text, ...o });
  const kv = (pairs: [string, string][], colon = true) => pairs.forEach(([k, v]) => push(k ? pad(colon ? `${k}:` : k, v, width) : v));

  push(model.business, { bold: true, big: s.template === 'bold' || s.template === 'elegant', center: true });
  if (model.tagline) wrapText(model.tagline, width).forEach((l) => push(l, { center: true }));
  model.contact.forEach((c) => wrapText(c, width).forEach((l) => push(l, { center: true })));
  if (model.header) wrapText(model.header, width).forEach((l) => push(l, { center: true }));
  if (!compact) push('');
  if (model.title) push(model.title, { bold: true, center: true });
  model.banner.forEach((b) => push(b, { bold: true, center: true }));
  model.meta.forEach(([k, v], i) => push(pad(`${k}:`, v, width), { bold: i === 0 }));
  kv(model.top);
  push(rule);
  for (const it of model.items) {
    if (compact) {
      push(pad(`${it.one ? '' : `${it.qty} `}${it.name}`, it.total, width));
    } else {
      push(it.name.slice(0, width));
      const left = `  ${it.qty}${s.show.unitPrice ? ` x ${it.unitPrice}` : ''}${it.sku ? `  ${it.sku}` : ''}`;
      push(pad(left, it.total, width));
    }
    if (it.discount) push(pad('  Discount', it.discount, width));
    for (const sn of it.serials) push(`  S/N: ${sn}`);
  }
  push(rule);
  if (model.itemCount) push(model.itemCount);
  for (const t of model.totals) push(pad(t.label, t.value, width), { bold: t.grand, big: t.grand && s.template === 'bold' });
  if (model.payments.length) {
    if (!compact) push('');
    kv(model.payments, false);
  }
  if (model.taxSummary.length) {
    push(rule);
    if (!compact) push(pad('VAT summary', 'Taxable    Tax', width));
    for (const t of model.taxSummary) push(pad(t.label, `${t.taxable}  ${t.tax}`, width));
  }
  if (model.loyalty.length) {
    push(rule);
    kv(model.loyalty);
  }
  if (model.savings) push(model.savings, { bold: true, center: true });
  const fiscal = sale.tims ? timsLines(sale, width) : etimsLines(sale, width, simulatorSerialNumber);
  if (fiscal.length) {
    push(rule);
    fiscal.forEach((l) => push(l));
  }
  if (model.bottom.length) {
    push(rule);
    kv(model.bottom);
  }
  if (model.message) {
    push('');
    wrapText(model.message, width).forEach((l) => push(l, { bold: true, center: true }));
  }
  if (model.returnPolicy) {
    push('');
    wrapText(model.returnPolicy, width).forEach((l) => push(l, { center: true }));
  }
  return out;
}

export function renderReceiptText(tenant: ReceiptTenant, sale: ReceiptSale, opts: ReceiptOptions = {}): string {
  const model = buildModel(tenant, sale, opts);
  const width = opts.width ?? RECEIPT_WIDTH_CHARS[model.s.paper];
  const lines = textLines(model, sale, width, tenant.settings?.simulatorReceiptSerialNumber).map((l) => (l.center ? center(l.text, width) : l.text));
  const end = [model.footer ? wrapText(model.footer, width).map((l) => center(l, width)).join('\n') : '', model.s.show.poweredBy ? center('Powered by Afey POS', width) : ''].filter(Boolean);
  return [...lines, '', ...end].join('\n').replace(/\n{3,}/g, '\n\n');
}

/** A short slip proving the chosen printer works (and the drawer opens), printed from Hardware → This computer. */
export function testSlipEscPos(business: string, printer: string, width: number, openDrawer: boolean): Buffer {
  const b = new EscPosBuilder(width);
  b.align('center').size(true).bold(true).line('TEST PRINT');
  b.size(false).line(business).line();
  b.align('left').line(`Printer: ${printer.slice(0, width)}`);
  b.line(`Printed: ${new Date().toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' })}`);
  b.line('-'.repeat(width));
  b.line('If you can read this, receipts will print');
  b.line('here by themselves after every sale.');
  if (openDrawer) {
    b.line('The cash drawer should have opened.');
    b.openDrawer();
  }
  b.feed(3).cut();
  return b.build();
}

export function renderReceiptEscPos(tenant: ReceiptTenant, sale: ReceiptSale, opts: ReceiptOptions = {}): Buffer {
  const model = buildModel(tenant, sale, opts);
  const width = opts.width ?? RECEIPT_WIDTH_CHARS[model.s.paper];
  const b = new EscPosBuilder(width);
  for (const l of textLines(model, sale, width, tenant.settings?.simulatorReceiptSerialNumber)) {
    b.align(l.center ? 'center' : 'left');
    if (l.bold) b.bold(true);
    // Double size halves the characters per line: only for short text.
    if (l.big && l.text.trim().length <= width / 2) b.size(true).line(l.text.trim()).size(false);
    else b.line(l.text);
    if (l.bold) b.bold(false);
  }
  b.line().align('center');
  if (sale.etims?.simulated && !(sale.tims?.status === 'signed' && !sale.tims.simulated) && opts.simulatorQrDataUri) {
    const raster = simulatorQrRaster(opts.simulatorQrDataUri);
    if (raster) b.align('center').raster(raster.width, raster.height, raster.data).line().line('').line();
  } else if (model.qrUrl) b.qr(model.qrUrl, 3).line();
  if (model.footer) wrapText(model.footer, width).forEach((l) => b.line(l));
  if (model.barcode) b.barcode(model.barcode).line();
  if (model.s.show.poweredBy) b.line('Powered by Afey POS');
  b.feed(4).cut();
  if (opts.openDrawer) b.openDrawer(0);
  return b.build();
}

interface CashierWorkOrder {
  number: string;
  customerName?: string | null;
  priceList?: string | null;
  createdAt?: Date | string | null;
  lines: { name?: string | null; sku?: string | null; qty?: number | null; unitCode?: string | null; unitPriceCents?: number | null; totalCents?: number | null; discountCents?: number | null }[];
  cartDiscountCents?: number | null;
  roundingCents?: number | null;
  totalCents?: number | null;
}

function workOrderDate(tenant: ReceiptTenant, value?: Date | string | null) {
  const date = value ? new Date(value) : new Date();
  return new Intl.DateTimeFormat(tenant.settings?.locale ?? 'en-KE', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: tenant.settings?.timezone ?? 'Africa/Nairobi',
  }).format(date);
}

function workOrderMoney(tenant: ReceiptTenant, cents?: number | null) {
  return formatMoney(cents ?? 0, tenant.settings?.currency ?? 'KES').replace(/\u00a0/g, ' ');
}

function workOrderQty(qty?: number | null) {
  return Number(qty ?? 0).toLocaleString('en-KE', { maximumFractionDigits: 3 });
}

function wrappedWorkText(value: string, width: number): string[] {
  const words = value.replace(/[^\x20-\x7e]/g, '').split(/\s+/).filter(Boolean);
  const out: string[] = [];
  let line = '';
  for (const word of words) {
    if (line && line.length + word.length + 1 > width) { out.push(line); line = ''; }
    if (word.length > width) {
      if (line) out.push(line);
      for (let i = 0; i < word.length; i += width) out.push(word.slice(i, i + width));
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) out.push(line);
  return out.length ? out : [''];
}

/** A pre-payment cashier work ticket. This is deliberately not a fiscal/tax receipt and never opens the drawer. */
export function renderCashierWorkEscPos(tenant: ReceiptTenant, order: CashierWorkOrder, width = 42): Buffer {
  const b = new EscPosBuilder(width);
  b.align('center').bold(true).size(true).line('CASHIER ORDER').size(false).line('WORK COPY - UNPAID').bold(false);
  b.line('NOT A TAX RECEIPT').line(tenant.name).line();
  b.align('left').bold(true).line(`Order: ${order.number}`).bold(false);
  b.line(`Date: ${workOrderDate(tenant, order.createdAt)}`);
  b.line(`Customer: ${order.customerName || 'Walk-in'}`);
  if (order.priceList) b.line(`Price: ${order.priceList}`);
  b.line('-'.repeat(width));
  for (const line of order.lines) {
    const title = `${workOrderQty(line.qty)} ${line.unitCode || ''} ${line.name || 'Item'}`.trim();
    wrappedWorkText(title, width).forEach((part) => b.line(part));
    b.line(`  ${workOrderMoney(tenant, line.unitPriceCents)} x ${workOrderQty(line.qty)} = ${workOrderMoney(tenant, line.totalCents)}`);
    if ((line.discountCents ?? 0) > 0) b.line(`  Item discount: ${workOrderMoney(tenant, line.discountCents)}`);
  }
  if ((order.cartDiscountCents ?? 0) > 0) b.line(`Cart discount: ${workOrderMoney(tenant, order.cartDiscountCents)}`);
  if ((order.roundingCents ?? 0) !== 0) b.line(`Rounding: ${workOrderMoney(tenant, order.roundingCents)}`);
  b.line('-'.repeat(width)).bold(true).line(`TOTAL: ${workOrderMoney(tenant, order.totalCents)}`).bold(false);
  b.line().align('center').line('Take payment at cashier desk').feed(4).cut();
  return b.build();
}

/** HTML fallback for the same pre-payment cashier work ticket. */
export function renderCashierWorkHtml(tenant: ReceiptTenant, order: CashierWorkOrder): string {
  const rows = order.lines.map((line) => `<tr><td><strong>${esc(line.name || 'Item')}</strong>${line.sku ? `<small>${esc(line.sku)}</small>` : ''}${(line.discountCents ?? 0) > 0 ? `<small>Discount ${esc(workOrderMoney(tenant, line.discountCents))}</small>` : ''}</td><td>${esc(workOrderQty(line.qty))} ${esc(line.unitCode || '')}</td><td>${esc(workOrderMoney(tenant, line.unitPriceCents))}</td><td>${esc(workOrderMoney(tenant, line.totalCents))}</td></tr>`).join('');
  const extraDiscount = (order.cartDiscountCents ?? 0) > 0 ? `<div class="total"><span>Cart discount</span><span>${esc(workOrderMoney(tenant, order.cartDiscountCents))}</span></div>` : '';
  const rounding = (order.roundingCents ?? 0) !== 0 ? `<div class="total"><span>Rounding</span><span>${esc(workOrderMoney(tenant, order.roundingCents))}</span></div>` : '';
  return `<!doctype html><html><head><meta charset="utf-8"><title>Cashier order ${esc(order.number)}</title><style>
    @page{size:80mm auto;margin:4mm}*{box-sizing:border-box}body{width:72mm;margin:0 auto;color:#111;font:12px Arial,sans-serif}
    h1{font-size:19px;text-align:center;margin:0 0 4px}p{margin:3px 0}.notice{text-align:center;font-weight:700;border:1px solid #111;padding:5px;margin-bottom:8px}
    .meta{margin:8px 0}.meta strong{display:inline-block;min-width:58px}table{border-collapse:collapse;width:100%;font-size:11px}th,td{padding:5px 2px;border-bottom:1px solid #bbb;text-align:right;vertical-align:top}th:first-child,td:first-child{text-align:left}small{display:block;color:#444;margin-top:2px}
    .total{display:flex;justify-content:space-between;padding:4px 0}.grand{font-size:15px;font-weight:700;border-top:1px solid #111;margin-top:3px;padding-top:7px}.foot{text-align:center;margin-top:12px}
    @media print{body{width:auto}}
  </style></head><body><div class="notice">UNPAID WORK COPY<br>NOT A TAX RECEIPT</div><h1>${esc(tenant.name)}</h1><p><strong>Cashier order:</strong> ${esc(order.number)}</p><p><strong>Date:</strong> ${esc(workOrderDate(tenant, order.createdAt))}</p><p><strong>Customer:</strong> ${esc(order.customerName || 'Walk-in')}</p><p><strong>Price list:</strong> ${esc(order.priceList || 'retail')}</p><table><thead><tr><th>Item</th><th>Qty</th><th>Price</th><th>Amount</th></tr></thead><tbody>${rows}</tbody></table>${extraDiscount}${rounding}<div class="total grand"><span>Total due</span><span>${esc(workOrderMoney(tenant, order.totalCents))}</span></div><p class="foot">Take payment at cashier desk</p></body></html>`;
}

// ---------- HTML (browser printing and the Settings preview) ----------

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const nl = (s: string) => esc(s).replace(/\n/g, '<br>');

const TEMPLATE_CSS: Record<ReceiptSettings['template'], string> = {
  classic: `body{font-family:ui-monospace,Menlo,Consolas,"Courier New",monospace}.rule{border-top:1px dashed #000}.grand{font-size:1.25em}`,
  modern: `body{font-family:"Open Sans",system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif}.biz{letter-spacing:.02em}.rule{border-top:1px solid #000}
    .items thead th{border-bottom:1.5px solid #000;font-size:.78em;text-transform:uppercase;letter-spacing:.06em;padding-bottom:3px}
    .grandbox{border:2px solid #000;border-radius:6px;padding:6px 8px;margin:6px 0}.title{background:#000;color:#fff;padding:2px 0;border-radius:3px}`,
  compact: `body{font-family:ui-monospace,Menlo,Consolas,monospace;line-height:1.2}.rule{border-top:1px dotted #000;margin:3px 0}.sec{margin:3px 0}.grand{font-size:1.1em}`,
  bold: `body{font-family:"Arial Black","Helvetica Neue",Arial,sans-serif}.biz{font-size:1.8em;text-transform:uppercase;line-height:1.05}.rule{border-top:3px solid #000}
    .grandbox{background:#000;color:#fff;padding:7px 8px;margin:6px 0;-webkit-print-color-adjust:exact;print-color-adjust:exact}.grand{font-size:1.4em}.title{border:2px solid #000;padding:2px 0}`,
  elegant: `body{font-family:Georgia,"Times New Roman",serif}.biz{font-size:1.6em;font-style:italic;font-weight:400}.title{letter-spacing:.3em;font-size:.85em}
    .rule{border:0;text-align:center;height:auto}.rule::before{content:"\\2766";display:block;font-size:1em;line-height:1.2}.grand{font-size:1.25em}.sec{margin:9px 0}`,
};

export function renderReceiptHtml(tenant: ReceiptTenant, sale: ReceiptSale, opts: ReceiptOptions = {}): string {
  const model = buildModel(tenant, sale, opts);
  const { s } = model;
  const paperMm = s.paper === '58mm' ? 58 : 80;
  const bodyMm = paperMm - 8;
  const fontPx = { small: 11, normal: 12.5, large: 14 }[s.fontSize];
  const kv = (pairs: [string, string][], cls = '') => pairs.map(([k, v]) => `<div class="kv ${cls}"><span>${esc(k)}</span><span>${esc(v)}</span></div>`).join('');
  const rule = '<div class="rule"></div>';
  const signedFiscalReceipt = (sale.etims?.status === 'signed' && !sale.etims.simulated) || (sale.tims?.status === 'signed' && !sale.tims.simulated);
  let qrSvg = '';
  if (sale.etims?.simulated && !(sale.tims?.status === 'signed' && !sale.tims.simulated) && opts.simulatorQrDataUri) {
    qrSvg = `<div class="qr simulated-qr"><img src="${opts.simulatorQrDataUri}" alt="Simulated QR code"><div class="small"></div></div>`;
  } else if (model.qrUrl) {
    const qr = qrcode(0, 'M');
    qr.addData(model.qrUrl);
    qr.make();
    const qrCaption = sale.etims?.simulated || sale.tims?.simulated ? '' : sale.etims?.device === 'digitax' && sale.etims.status !== 'signed' ? 'DigiTax status' : 'Scan to verify with KRA';
    qrSvg = `<div class="qr${signedFiscalReceipt ? ' fiscal-qr' : ''}">${qr.createSvgTag({ cellSize: 3, margin: 2, scalable: true })}<div class="small">${esc(qrCaption)}</div></div>`;
  }
  const compact = s.template === 'compact';
  const items = model.items.map((it) => compact
    ? `<tr><td>${it.one ? '' : `${esc(it.qty)} × `}${esc(it.name)}${it.discount ? `<div class="small">Discount ${esc(it.discount)}</div>` : ''}</td><td class="r">${esc(it.total)}</td></tr>`
    : `<tr><td><div class="iname">${esc(it.name)}</div>${it.sku ? `<div class="small">${esc(it.sku)}</div>` : ''}${it.discount ? `<div class="small">Discount ${esc(it.discount)}</div>` : ''}${it.serials.map((x) => `<div class="small">S/N ${esc(x)}</div>`).join('')}</td>
       <td class="c">${esc(it.qty)}</td>${s.show.unitPrice ? `<td class="r">${esc(it.unitPrice)}</td>` : ''}<td class="r">${esc(it.total)}</td></tr>`).join('');
  const head = compact ? '' : `<thead><tr><th class="l">Item</th><th class="c">Qty</th>${s.show.unitPrice ? '<th class="r">Price</th>' : ''}<th class="r">Total</th></tr></thead>`;
  const grand = model.totals.find((t) => t.grand)!;
  const etims = sale.tims ? timsLines(sale, 40) : etimsLines(sale, 40, tenant.settings?.simulatorReceiptSerialNumber);
  const signedTims = sale.tims?.status === 'signed' && !sale.tims.simulated;
  const signedDigitax = sale.etims?.device === 'digitax' && sale.etims.status === 'signed';
  const digitaxValue = (value?: string | number | null) => esc(value == null || value === '' ? '-' : String(value));
  const digitaxRow = (label: string, value?: string | number | null) => `<div class="fiscal-row"><span>${esc(label)}</span><strong>${digitaxValue(value)}</strong></div>`;
  const digitaxReceipt = signedDigitax ? `<section class="fiscal" aria-label="Control unit information">
    <div class="fiscal-head"><strong>CU INFO</strong><span>Signed receipt</span></div>
    <div class="fiscal-rows">
      ${digitaxRow('Invoice number', sale.etims?.digitaxInvoiceNo)}
      ${digitaxRow('Receipt number', sale.etims?.rcptNo)}
      ${digitaxRow('Control unit', sale.etims?.digitaxSerialNo)}
      ${(sale.etims?.digitaxDate || sale.etims?.digitaxTime) ? digitaxRow('Date and time', [sale.etims?.digitaxDate, sale.etims?.digitaxTime].filter(Boolean).join(' ')) : ''}
    </div>
    <div class="fiscal-code"><span>Internal data</span><code>${digitaxValue(sale.etims?.intrlData)}</code></div>
    <div class="fiscal-code"><span>Receipt signature</span><code>${digitaxValue(sale.etims?.rcptSign)}</code></div>
  </section>` : '';
  const timsValue = (value?: string | number | null) => esc(value == null || value === '' ? '-' : String(value));
  const timsRow = (label: string, value?: string | number | null) => `<div class="fiscal-row"><span>${esc(label)}</span><strong>${timsValue(value)}</strong></div>`;
  const timsReceipt = signedTims ? `<section class="fiscal" aria-label="Control unit information">
    <div class="fiscal-head"><strong>CU INFO</strong><span>Signed receipt</span></div>
    <div class="fiscal-rows">
      ${timsRow('Invoice number', sale.tims?.cuInvoiceNo)}
      ${sale.tims?.rcptNo != null && sale.tims.rcptNo > 0 ? timsRow('Receipt number', sale.tims.rcptNo) : ''}
      ${timsRow('Control unit', sale.tims?.cuSerial)}
      ${timsRow('Date and time', etimsTime(sale.tims?.fiscalDateTime))}
    </div>
    ${sale.tims?.intrlData ? `<div class="fiscal-code"><span>Internal data</span><code>${timsValue(sale.tims.intrlData)}</code></div>` : ''}
    ${sale.tims?.rcptSign ? `<div class="fiscal-code"><span>Receipt signature</span><code>${timsValue(sale.tims.rcptSign)}</code></div>` : ''}
  </section>` : '';
  const fiscalContent = signedTims ? timsReceipt : signedDigitax ? digitaxReceipt : etims.length ? `<div class="etims">${etims.map(esc).join('<br>')}</div>` : '';
  const fiscalReceipt = fiscalContent
    ? `${rule}<div class="receipt-fiscal-layout${qrSvg ? ' has-qr' : ''}"><div class="receipt-fiscal-info">${fiscalContent}</div>${qrSvg ? `<div class="receipt-fiscal-qr">${qrSvg}</div>` : ''}</div>`
    : qrSvg;

  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(receiptDisplayNumber(sale.number))}</title><style>
  @page{size:${paperMm}mm auto;margin:4mm}
  *{box-sizing:border-box}html{background:#fff}
  body{width:${bodyMm}mm;max-width:100%;margin:0 auto;padding:2mm 0;color:#000;font-size:${fontPx}px;line-height:1.4}
  .c{text-align:center;white-space:nowrap}.r{text-align:right;white-space:nowrap}.l{text-align:left}
  .logo{display:block;margin:0 auto 4px;max-width:60%;max-height:22mm;object-fit:contain}
  .biz{font-weight:700;font-size:1.35em;text-align:center}
  .muted{text-align:center;font-size:.92em}.small{font-size:.82em}
  .title{text-align:center;font-weight:700;margin:6px 0 4px}.banner{text-align:center;font-weight:700}
  .sec{margin:6px 0}.rule{margin:6px 0}
  .kv{display:flex;justify-content:space-between;gap:8px}.kv span:last-child{text-align:right}
  .receipt-meta{margin:5px 0 7px;padding:3px 6px;border:1px solid #b9cde4;border-radius:5px;background:linear-gradient(135deg,#f4f9ff,#fff 62%,#f4f8fb);font-size:.9em;-webkit-print-color-adjust:exact;print-color-adjust:exact}
  .receipt-meta-row{display:flex;justify-content:space-between;align-items:baseline;gap:6px;padding:1.5px 0;border-bottom:1px dotted #cbd7e4;line-height:1.18}
  .receipt-meta-row:last-child{border-bottom:0}
  .receipt-meta-row span:first-child{flex:0 0 31%;color:#52667d;font-size:.8em;letter-spacing:.01em}
  .receipt-meta-row span:last-child{flex:1;min-width:0;text-align:right;overflow-wrap:anywhere;font-weight:600;color:#172b45}
  .receipt-meta-row:first-child{font-size:.98em}
  .receipt-meta-row:first-child span{font-weight:750;color:#14263b}
  @media print{.receipt-meta{background:#f5f8fc!important;border-color:#879bb0}}
  table.items{width:100%;border-collapse:collapse}.items td,.items th{padding:2px 0;vertical-align:top}.items td+td,.items th+th{padding-left:6px}
  .iname{font-weight:600}
  .grand{font-weight:800}.grandbox{margin:4px 0}
  .tax td{padding:1px 0}.tax td+td{padding-left:6px}
  .savings{text-align:center;font-weight:700;margin:6px 0}
  .msg{text-align:center;font-weight:700}
  .qr{text-align:center;margin:4px 0}.qr svg,.qr img{width:20mm;height:20mm}
  .qr.simulated-qr img{display:block;width:20mm;height:20mm;object-fit:contain;margin:0 auto 1px}.qr.simulated-qr .small{font-weight:700;font-size:.58em;line-height:1.1}
  .qr.fiscal-qr{margin:0}.qr.fiscal-qr svg{width:15mm;height:15mm}.qr.fiscal-qr .small{font-size:.58em;margin-top:1px}
  .bc{text-align:center;margin:8px 0 2px}.bc svg{max-width:85%;height:12mm}
  .etims{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.68em;line-height:1.18;word-break:break-all}
  .receipt-fiscal-layout{margin:2px 0;break-inside:avoid;page-break-inside:avoid}.receipt-fiscal-layout.has-qr{display:grid;grid-template-columns:minmax(0,1fr) 17mm;gap:2mm;align-items:center}
  .receipt-fiscal-info{min-width:0}.receipt-fiscal-info .etims{padding:1mm 0}.receipt-fiscal-qr .qr{margin:0}.receipt-fiscal-qr .qr svg,.receipt-fiscal-qr .qr img{width:15mm;height:15mm}
  .fiscal{margin:0;border:1px solid #222;padding:2px 3px;font-size:.76em;line-height:1.16;break-inside:avoid;page-break-inside:avoid}
  .fiscal-head{display:flex;justify-content:space-between;align-items:center;gap:6px;padding-bottom:3px;border-bottom:1px solid #222;font-size:.72em;letter-spacing:.04em;text-transform:uppercase}
  .fiscal-head span{font-size:.86em;font-weight:400;letter-spacing:0;text-transform:none}
  .fiscal-rows{padding:2px 0;border-bottom:1px dotted #777}
  .fiscal-row{display:flex;justify-content:space-between;align-items:baseline;gap:4px;padding:1px 0;font-size:.65em}
  .fiscal-row span{flex:0 0 auto;color:#444}.fiscal-row strong{min-width:0;text-align:right;overflow-wrap:anywhere;font-weight:600}
  .fiscal-code{padding-top:3px}.fiscal-code span{display:block;margin-bottom:1px;color:#444;font-size:.65em;font-weight:700;letter-spacing:.04em;text-transform:uppercase}
  .fiscal-code code{display:block;font: .67em/1.2 ui-monospace,Menlo,Consolas,monospace;overflow-wrap:anywhere;word-break:break-all}
  ${TEMPLATE_CSS[s.template]}
  @media screen{body{padding:14px 12px;box-shadow:0 1px 3px rgba(0,0,0,.15);margin:10px auto}html{background:#e9ebee}body{background:#fff}}
  </style></head><body>
  ${s.show.logo && opts.logoDataUri ? `<img class="logo" src="${opts.logoDataUri}" alt="">` : ''}
  <div class="biz">${esc(model.business)}</div>
  ${model.tagline ? `<div class="muted"><em>${esc(model.tagline)}</em></div>` : ''}
  ${model.contact.map((c) => `<div class="muted">${esc(c)}</div>`).join('')}
  ${model.header ? `<div class="muted sec">${nl(model.header)}</div>` : ''}
  ${model.title ? `<div class="title">${esc(model.title)}</div>` : ''}
  ${model.banner.map((b) => `<div class="banner">${esc(b)}</div>`).join('')}
  <div class="receipt-meta">${kv(model.meta, 'receipt-meta-row')}</div>
  ${model.top.length ? `<div class="sec">${kv(model.top)}</div>` : ''}
  ${rule}
  <table class="items">${head}<tbody>${items}</tbody></table>
  ${rule}
  ${model.itemCount ? `<div class="small">${esc(model.itemCount)}</div>` : ''}
  ${model.totals.filter((t) => !t.grand).map((t) => `<div class="kv"><span>${esc(t.label)}</span><span>${esc(t.value)}</span></div>`).join('')}
  <div class="grandbox"><div class="kv grand"><span>${esc(grand.label)}</span><span>${esc(grand.value)}</span></div></div>
  ${model.payments.length ? `<div class="sec">${kv(model.payments)}</div>` : ''}
  ${model.taxSummary.length ? `${rule}<table class="items tax small"><thead><tr><th class="l">VAT summary</th><th class="r">Taxable</th><th class="r">Tax</th></tr></thead><tbody>${model.taxSummary.map((t) => `<tr><td>${esc(t.label)}</td><td class="r">${esc(t.taxable)}</td><td class="r">${esc(t.tax)}</td></tr>`).join('')}</tbody></table>` : ''}
  ${model.loyalty.length ? `${rule}<div class="sec">${kv(model.loyalty)}</div>` : ''}
  ${model.savings ? `<div class="savings">${esc(model.savings)}</div>` : ''}
  ${fiscalReceipt}
  ${model.bottom.length ? `${rule}<div class="sec">${kv(model.bottom)}</div>` : ''}
  ${model.message ? `<div class="msg sec">${nl(model.message)}</div>` : ''}
  ${model.returnPolicy ? `<div class="muted small sec">${nl(model.returnPolicy)}</div>` : ''}
  ${model.footer ? `<div class="muted sec">${nl(model.footer)}</div>` : ''}
  ${model.barcode ? `<div class="bc">${code128Svg(model.barcode, 40, 1.4)}<div class="small">${esc(model.barcode)}</div></div>` : ''}
  ${s.show.poweredBy ? '<div class="muted small">Powered by Afey POS</div>' : ''}
  </body></html>`;
  return html.replace(/\n\s+/g, '\n');
}

// ---------- context ----------

function logoDataUri(tenant: ReceiptTenant): string | null {
  const id = tenant.settings?.logoFileId;
  if (!id || !tenant._id) return null;
  const file = tenantFilePath(String(tenant._id), id);
  if (!file) return null;
  const type = { '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp' }[path.extname(file)] ?? 'image/png';
  try {
    return `data:${type};base64,${fs.readFileSync(file).toString('base64')}`;
  } catch {
    return null;
  }
}

function simulatorQrDataUri(tenant: ReceiptTenant): string | null {
  const id = tenant.settings?.simulatorReceiptQrFileId;
  if (!id || !tenant._id) return null;
  const file = tenantFilePath(String(tenant._id), id);
  if (!file || path.extname(file) !== '.png') return null;
  try {
    return `data:image/png;base64,${fs.readFileSync(file).toString('base64')}`;
  } catch {
    return null;
  }
}

/** Decode the PNG produced by the settings image uploader and pack it for ESC/POS raster printing. */
function simulatorQrRaster(dataUri: string): { width: number; height: number; data: Buffer } | null {
  try {
    const base64 = dataUri.match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/)?.[1];
    if (!base64) return null;
    const png = Buffer.from(base64, 'base64');
    if (png.length < 33 || !png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return null;
    let width = 0, height = 0, bitDepth = 0, colorType = 0;
    const compressed: Buffer[] = [];
    for (let offset = 8; offset + 12 <= png.length;) {
      const length = png.readUInt32BE(offset);
      const type = png.toString('ascii', offset + 4, offset + 8);
      const chunk = png.subarray(offset + 8, offset + 8 + length);
      if (offset + 12 + length > png.length) return null;
      if (type === 'IHDR') { width = chunk.readUInt32BE(0); height = chunk.readUInt32BE(4); bitDepth = chunk[8]!; colorType = chunk[9]!; }
      if (type === 'IDAT') compressed.push(chunk);
      if (type === 'IEND') break;
      offset += length + 12;
    }
    const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : colorType === 4 ? 2 : 0;
    if (!width || !height || width * height > 4_000_000 || bitDepth !== 8 || !channels) return null;
    const stride = width * channels;
    const raw = zlib.inflateSync(Buffer.concat(compressed));
    if (raw.length < (stride + 1) * height) return null;
    const pixels = Buffer.alloc(stride * height);
    const paeth = (a: number, b: number, c: number) => { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; };
    for (let y = 0; y < height; y++) {
      const source = y * (stride + 1), filter = raw[source]!;
      for (let x = 0; x < stride; x++) {
        const value = raw[source + 1 + x]!, left = x >= channels ? pixels[y * stride + x - channels]! : 0;
        const up = y ? pixels[(y - 1) * stride + x]! : 0, upperLeft = y && x >= channels ? pixels[(y - 1) * stride + x - channels]! : 0;
        const predictor = filter === 1 ? left : filter === 2 ? up : filter === 3 ? Math.floor((left + up) / 2) : filter === 4 ? paeth(left, up, upperLeft) : 0;
        pixels[y * stride + x] = (value + predictor) & 255;
      }
    }
    const outWidth = Math.min(width, 160), outHeight = Math.max(1, Math.round(height * outWidth / width));
    const rowBytes = Math.ceil(outWidth / 8), packed = Buffer.alloc(rowBytes * outHeight, 0);
    for (let y = 0; y < outHeight; y++) for (let x = 0; x < outWidth; x++) {
      const sx = Math.min(width - 1, Math.floor(x * width / outWidth)), sy = Math.min(height - 1, Math.floor(y * height / outHeight)), i = sy * stride + sx * channels;
      const red = pixels[i]!, green = channels > 1 ? pixels[i + 1]! : red, blue = channels > 2 ? pixels[i + 2]! : red;
      const alpha = channels === 4 ? pixels[i + 3]! : 255;
      const luminance = (red * 299 + green * 587 + blue * 114) / 1000 * alpha / 255 + 255 * (255 - alpha) / 255;
      if (luminance < 170) {
        const index = y * rowBytes + (x >> 3);
        packed[index] = packed[index]! | (0x80 >> (x & 7));
      }
    }
    return { width: outWidth, height: outHeight, data: packed };
  } catch {
    return null;
  }
}

/** Names of the cashier, till, branch and customer printed on a receipt (inside the tenant context). */
export async function receiptContext(tenant: ReceiptTenant, sale: { cashierId?: unknown; tillId?: unknown; branchId?: unknown; customerId?: unknown }, userId?: unknown): Promise<ReceiptOptions> {
  const [user, till, branch, customer] = await Promise.all([
    userId ?? sale.cashierId ? User.findById(userId ?? sale.cashierId, { name: 1 }).lean() : null,
    sale.tillId ? Till.findById(sale.tillId, { name: 1, code: 1 }).lean() : null,
    sale.branchId ? Branch.findById(sale.branchId, { name: 1 }).lean() : null,
    sale.customerId ? Customer.findById(sale.customerId, { name: 1, phone: 1, loyaltyPoints: 1 }).lean() : null,
  ]);
  return {
    cashierName: user?.name,
    tillName: till ? `${till.name}${till.code ? ` (${till.code})` : ''}` : undefined,
    branchName: branch?.name,
    customer: customer ? { name: customer.name, phone: customer.phone, points: customer.loyaltyPoints } : null,
    logoDataUri: logoDataUri(tenant),
    simulatorQrDataUri: simulatorQrDataUri(tenant),
  };
}

interface ReceiptReturn {
  number: string;
  createdAt: Date | string;
  lines: { name?: string | null; qty?: number | null; refundCents?: number | null; taxCents?: number | null }[];
  refundCents?: number | null;
  refundMethod?: string | null;
  reason?: string | null;
  isVoid?: boolean | null;
  etims?: ReceiptSale['etims'];
  tims?: ReceiptSale['tims'];
}

/** A return printed as a credit note: same layout as a receipt, refund lines and the KRA block of the credit note. */
export function creditNoteAsReceipt(ret: ReceiptReturn, sale: { number: string }): { header: string; sale: ReceiptSale } {
  const lines = ret.lines.map((l) => ({ name: l.name, qty: l.qty, unitCode: '', unitPriceCents: l.qty ? Math.round((l.refundCents ?? 0) / l.qty) : 0, totalCents: l.refundCents }));
  const method = ret.refundMethod === 'credit_note' ? 'store credit' : ret.refundMethod === 'account' ? 'to account' : (ret.refundMethod ?? 'cash');
  return {
    header: `CREDIT NOTE ${ret.number}\nFor receipt ${receiptDisplayNumber(sale.number)}${ret.reason ? `\nReason: ${ret.reason}` : ''}`,
    sale: {
      number: ret.number, completedAt: ret.createdAt, lines, totalCents: ret.refundCents ?? 0, taxCents: ret.lines.reduce((a, l) => a + (l.taxCents ?? 0), 0),
      payments: [{ method: `refund ${method}`, amountCents: ret.refundCents ?? 0 }], etims: ret.etims, tims: ret.tims,
    },
  };
}

/** A realistic sale for the Settings > Receipts preview. */
export function sampleSale(): ReceiptSale {
  return {
    number: 'RCP-000123', completedAt: new Date(),
    lines: [
      { name: 'Fresh Milk 500ml', sku: 'MILK500', qty: 2, unitCode: 'pc', unitPriceCents: 6500, listPriceCents: 6500, totalCents: 13000, taxRateBp: 0, taxCents: 0 },
      { name: 'White Bread 400g', sku: 'BRD400', qty: 1, unitCode: 'pc', unitPriceCents: 6000, listPriceCents: 6500, totalCents: 6000, taxRateBp: 1600, taxCents: 828 },
      { name: 'Sugar 2kg', sku: 'SUG2KG', qty: 1, unitCode: 'pc', unitPriceCents: 32000, listPriceCents: 32000, totalCents: 30000, discountCents: 2000, taxRateBp: 1600, taxCents: 4138 },
      { name: 'Bananas (loose)', sku: 'BAN', qty: 1.25, unitCode: 'kg', unitPriceCents: 12000, listPriceCents: 12000, totalCents: 15000, taxRateBp: 0, taxCents: 0 },
    ],
    grossCents: 66000, discountCents: 2000, taxCents: 4966, totalCents: 64000,
    payments: [{ method: 'mpesa', amountCents: 40000, reference: 'SJK3AB12CD' }, { method: 'cash', amountCents: 24000, tenderedCents: 30000 }],
    changeCents: 6000, loyalty: { earned: 6, redeemed: 0 },
  };
}
