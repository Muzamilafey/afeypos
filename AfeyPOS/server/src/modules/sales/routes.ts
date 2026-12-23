import { Router } from 'express';
import { z } from 'zod';
import { Sale, SaleReturn, Customer, Tenant, User, Payout, Till } from '../../models/index.js';
import { parse, idParam, objectId, pagination, positiveCents, escapeRegex } from '../../http/validate.js';
import { can, requirePermission, assertBranchAccess, requireAnyPermission } from '../../http/auth.js';
import { idempotent } from '../../http/idempotency.js';
import { AppError, notFound } from '../../lib/errors.js';
import { emitToTenant } from '../../realtime/socket.js';
import { notify } from '../notifications/service.js';
import { denominationsFor, denominationTotalCents, formatMoney, mergeReceipt } from '@afeypos/shared';
import { checkout, checkoutSchema } from './checkout.js';
import { mpesaPhoneOf, processReturn, returnPolicy, returnSchema, voidSale, voidSchema } from './returns.js';
import { checkoutRulesOf, closeShift, hideExpected, openShift, recordCashDrop, recordCashMovement, shiftSummary } from './shifts.js';
import { Shift } from '../../models/index.js';
import { creditNoteAsReceipt, receiptContext, receiptDisplayNumber, renderReceiptEscPos, renderReceiptHtml, renderReceiptText } from '../hardware/receipt.js';
import { runAsPlatform } from '../../lib/context.js';
import { documentDate } from '../../lib/numbering.js';
import { audit } from '../../lib/audit.js';
import { consumeOverride } from '../auth/routes.js';

const router = Router();

router.post('/sales', requirePermission('sales.create'), idempotent('sale'), async (req, res) => {
  const input = parse(checkoutSchema, req.body);
  const { sale, replay } = await checkout(req, input);
  if (!replay) {
    emitToTenant(req.tenant!._id, 'sale.created', { id: sale._id, number: sale.number, totalCents: sale.totalCents, branchId: sale.branchId, tillId: sale.tillId });
  }
  res.status(replay ? 200 : 201).json({ data: sale, replay });
});

router.get('/sales', requirePermission('sales.read'), async (req, res) => {
  const q = parse(
    pagination.extend({ limit: z.coerce.number().int().min(1).max(250).default(25), from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), status: z.string().optional(), customerId: objectId.optional(), branchId: objectId.optional(), tillId: objectId.optional(), shiftId: objectId.optional(), cashierId: objectId.optional() }),
    req.query,
  );
  const timezone = req.tenant!.settings?.timezone ?? 'Africa/Nairobi';
  const midnight = (day: string) => {
    const [year, month, date] = day.split('-').map(Number);
    const utcGuess = new Date(Date.UTC(year, month - 1, date));
    const offsetAt = (at: Date) => {
      const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(at).map((part) => [part.type, part.value]));
      return Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second) - at.getTime();
    };
    const offset = offsetAt(utcGuess);
    const candidate = new Date(utcGuess.getTime() - offset);
    const correctedOffset = offsetAt(candidate);
    return correctedOffset === offset ? candidate : new Date(utcGuess.getTime() - correctedOffset);
  };
  const nextDay = (day: string) => {
    const next = new Date(`${day}T00:00:00.000Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    return next.toISOString().slice(0, 10);
  };
  for (const day of [q.from, q.to]) {
    if (day && new Date(`${day}T00:00:00.000Z`).toISOString().slice(0, 10) !== day) throw new AppError(400, 'INVALID_DATE', 'Choose a valid sales date');
  }
  if (q.from && q.to && q.from > q.to) throw new AppError(400, 'INVALID_DATE_RANGE', 'The start date must be on or before the end date');
  const filter: Record<string, unknown> = {};
  if (!can(req, 'sales.read.all')) filter.cashierId = req.auth!.userId;
  else if (q.cashierId) filter.cashierId = q.cashierId;
  if (req.auth!.branchIds.length) filter.branchId = { $in: req.auth!.branchIds };
  if (q.branchId) {
    assertBranchAccess(req, q.branchId);
    filter.branchId = q.branchId;
  }
  for (const k of ['status', 'customerId', 'tillId', 'shiftId'] as const) if (q[k]) filter[k] = q[k];
  if (q.from || q.to) filter.completedAt = { ...(q.from ? { $gte: midnight(q.from) } : {}), ...(q.to ? { $lt: midnight(nextDay(q.to)) } : {}) };
  if (q.q) {
    const displayNumber = /^\d+$/.test(q.q) ? q.q.replace(/^0+(?=\d)/, '') : '';
    filter.$or = [
      { number: new RegExp(escapeRegex(q.q), 'i') },
      { syncOriginalNumber: new RegExp(escapeRegex(q.q), 'i') },
      ...(displayNumber ? [{ number: new RegExp(`(?:^|-)0*${displayNumber}$`, 'i') }] : []),
      ...(displayNumber ? [{ syncOriginalNumber: new RegExp(`(?:^|-)0*${displayNumber}$`, 'i') }] : []),
      { 'payments.reference': q.q },
      { 'lines.serials': q.q },
    ];
  }
  const [data, total, [summary], paymentBreakdown] = await Promise.all([
    Sale.find(filter).sort({ completedAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    Sale.countDocuments(filter),
    Sale.aggregate([{ $match: filter }, { $group: { _id: null, receiptCount: { $sum: { $cond: [{ $ne: ['$status', 'voided'] }, 1, 0] } }, totalCents: { $sum: { $cond: [{ $ne: ['$status', 'voided'] }, '$totalCents', 0] } } } }]),
    Sale.aggregate([
      { $match: { $and: [filter, { status: { $ne: 'voided' } }] } },
      { $unwind: '$payments' },
      { $group: {
        _id: { $switch: {
          branches: [
            { case: { $eq: ['$payments.method', 'cash'] }, then: 'cash' },
            { case: { $eq: ['$payments.method', 'mpesa'] }, then: 'mpesa' },
          ],
          default: 'other',
        } },
        totalCents: { $sum: { $ifNull: ['$payments.amountCents', 0] } },
      } },
    ]),
  ]);
  const payments = { cashCents: 0, mpesaCents: 0, otherCents: 0 };
  for (const row of paymentBreakdown) {
    if (row._id === 'cash') payments.cashCents = row.totalCents ?? 0;
    else if (row._id === 'mpesa') payments.mpesaCents = row.totalCents ?? 0;
    else payments.otherCents = row.totalCents ?? 0;
  }
  const cashiers = new Map((await User.find({ _id: { $in: data.map((sale) => sale.cashierId).filter(Boolean) } }, { name: 1 }).lean()).map((user) => [String(user._id), user.name]));
  res.json({ data: data.map((sale) => ({ ...sale, cashierName: cashiers.get(String(sale.cashierId)) ?? 'Unknown cashier' })), total, page: q.page, limit: q.limit, summary: { receiptCount: summary?.receiptCount ?? 0, totalCents: summary?.totalCents ?? 0, ...payments } });
});

router.get('/sales/cashiers', requirePermission('sales.read'), async (req, res) => {
  const filter: Record<string, unknown> = { tenantId: req.tenant!._id };
  if (!can(req, 'sales.read.all')) filter.cashierId = req.auth!.userId;
  if (req.auth!.branchIds.length) filter.branchId = { $in: req.auth!.branchIds };
  const cashierIds = await Sale.distinct('cashierId', filter);
  const users = await User.find({ _id: { $in: cashierIds } }, { name: 1 }).sort({ name: 1 }).lean();
  res.json({ data: users.map((user) => ({ id: user._id, name: user.name })) });
});

/** Finds a sale for a return from a scanned or typed receipt number (the receipt barcode is the number). */
router.get('/sales/lookup', requirePermission('sales.read'), async (req, res) => {
  const { code } = parse(z.object({ code: z.string().trim().min(1).max(100) }), req.query);
  const displayNumber = /^\d+$/.test(code) ? code.replace(/^0+(?=\d)/, '') : '';
  const filter: Record<string, unknown> = { $or: [
    { number: new RegExp(`^${escapeRegex(code)}$`, 'i') },
    { syncOriginalNumber: new RegExp(`^${escapeRegex(code)}$`, 'i') },
    ...(displayNumber ? [{ number: new RegExp(`(?:^|-)0*${displayNumber}$`, 'i') }] : []),
    ...(displayNumber ? [{ syncOriginalNumber: new RegExp(`(?:^|-)0*${displayNumber}$`, 'i') }] : []),
    { 'payments.reference': code.toUpperCase() },
    { 'lines.serials': code },
  ] };
  if (req.auth!.branchIds.length) filter.branchId = { $in: req.auth!.branchIds };
  if (!can(req, 'sales.read.all') && !can(req, 'sales.return')) filter.cashierId = req.auth!.userId;
  const sales = await Sale.find(filter, { number: 1, syncOriginalNumber: 1, completedAt: 1, totalCents: 1, status: 1, customerId: 1, branchId: 1 }).sort({ completedAt: -1 }).limit(10).lean();
  res.json({ data: sales.map((sale) => ({ ...sale, receiptNumber: receiptDisplayNumber(sale.number) })) });
});

router.get('/sales/:id', requirePermission('sales.read'), async (req, res) => {
  const sale = await Sale.findById(idParam(req.params.id)).lean();
  if (!sale) throw notFound('Sale');
  if (!can(req, 'sales.read.all') && String(sale.cashierId) !== String(req.auth!.userId)) throw notFound('Sale');
  assertBranchAccess(req, sale.branchId);
  const returns = await SaleReturn.find({ saleId: sale._id }).lean();
  const customer = sale.customerId ? await Customer.findById(sale.customerId, { name: 1, phone: 1, email: 1 }).lean() : null;
  // What the return policy will ask for, so the till can warn before the cashier starts.
  const returnPolicyInfo = { windowDays: req.tenant!.settings?.returns?.windowDays ?? 14, approvalAboveCents: req.tenant!.settings?.returns?.approvalAboveCents ?? 0, restockByDefault: req.tenant!.settings?.returns?.restockByDefault ?? true, outsideWindow: returnPolicy(req.tenant!.settings ?? undefined, sale.completedAt ?? sale.createdAt, 0).length > 0, mpesaPhone: await mpesaPhoneOf(sale as any) };
  res.json({ data: { ...sale, returns, customer, returnPolicy: returnPolicyInfo } });
});

/** Cashiers without sales.return can still start a return; the service asks for a supervisor's approval. */
// Cashiers start returns (approval rules apply in processReturn); dedicated returns staff too.
const canStartReturn = requireAnyPermission('sales.return', 'sales.create');

router.post('/sales/:id/returns', canStartReturn, idempotent('sale-return'), async (req, res) => {
  const input = parse(returnSchema, req.body);
  const ret = await processReturn(req, idParam(req.params.id), input);
  emitToTenant(req.tenant!._id, 'sale.returned', { saleId: req.params.id, refundCents: ret.refundCents });
  res.status(201).json({ data: ret });
});

router.post('/sales/:id/void', requirePermission('sales.void'), idempotent('sale-void'), async (req, res) => {
  const input = parse(voidSchema, req.body);
  const sale = await voidSale(req, idParam(req.params.id), input);
  emitToTenant(req.tenant!._id, 'sale.voided', { id: sale._id, number: sale.number });
  res.json({ data: sale });
});

router.get('/returns', requirePermission('sales.read'), async (req, res) => {
  const q = parse(pagination.extend({ from: z.coerce.date().optional(), to: z.coerce.date().optional(), branchId: objectId.optional(), refundMethod: z.string().optional(), reasonCode: z.string().optional(), saleId: objectId.optional() }), req.query);
  const filter: Record<string, unknown> = {};
  if (!can(req, 'sales.read.all')) filter.processedBy = req.auth!.userId;
  if (req.auth!.branchIds.length) filter.branchId = { $in: req.auth!.branchIds };
  if (q.branchId) {
    assertBranchAccess(req, q.branchId);
    filter.branchId = q.branchId;
  }
  for (const k of ['refundMethod', 'reasonCode', 'saleId'] as const) if (q[k]) filter[k] = q[k];
  if (q.from || q.to) filter.createdAt = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) };
  if (q.q) {
    const sales = await Sale.find({ number: new RegExp(escapeRegex(q.q), 'i') }, { _id: 1 }).limit(50).lean();
    filter.$or = [{ number: new RegExp(escapeRegex(q.q), 'i') }, { saleId: { $in: sales.map((s) => s._id) } }];
  }
  const [rows, total] = await Promise.all([
    SaleReturn.find(filter).sort({ createdAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    SaleReturn.countDocuments(filter),
  ]);
  const sales = new Map((await Sale.find({ _id: { $in: rows.map((r) => r.saleId) } }, { number: 1 }).lean()).map((s) => [String(s._id), s.number]));
  const users = new Map((await User.find({ _id: { $in: rows.flatMap((r) => [r.processedBy, r.approvedBy].filter(Boolean)) } }, { name: 1 }).lean()).map((u) => [String(u._id), u.name]));
  const data = rows.map((r) => ({ ...r, saleNumber: sales.get(String(r.saleId)), processedByName: users.get(String(r.processedBy)), approvedByName: r.approvedBy ? users.get(String(r.approvedBy)) : undefined }));
  res.json({ data, total, page: q.page, limit: q.limit });
});

async function loadReturn(req: any) {
  const ret = await SaleReturn.findById(idParam(req.params.id)).lean();
  if (!ret) throw notFound('Return');
  assertBranchAccess(req, ret.branchId);
  if (!can(req, 'sales.read.all') && String(ret.processedBy) !== String(req.auth!.userId)) throw notFound('Return');
  const sale = (await Sale.findById(ret.saleId, { number: 1, completedAt: 1, totalCents: 1, status: 1 }).lean())!;
  return { ret, sale };
}

router.get('/returns/:id', requirePermission('sales.read'), async (req, res) => {
  const { ret, sale } = await loadReturn(req);
  const payout = ret.payoutId ? await Payout.findById(ret.payoutId, { status: 1, amountCents: 1, phone: 1, receiptNumber: 1, resultDesc: 1 }).lean() : null;
  res.json({ data: { ...ret, sale, payout } });
});

/** The credit note slip (text, HTML for browser printing, or ESC/POS for the bridge). */
router.get('/returns/:id/receipt', requirePermission('sales.read'), async (req, res) => {
  const { format, width } = parse(z.object({ format: z.enum(['html', 'text', 'escpos']).default('html'), width: z.coerce.number().int().min(24).max(64).optional() }), req.query);
  const { ret, sale } = await loadReturn(req);
  const tenant: any = await runAsPlatform(() => Tenant.findById(req.tenant!._id).lean());
  const note = creditNoteAsReceipt(ret as any, sale);
  const t = { ...tenant, settings: { ...tenant.settings, receiptHeader: note.header, receipt: { ...mergeReceipt(tenant.settings?.receipt), title: 'CREDIT NOTE' } } };
  const ctx = { ...(await receiptContext(tenant, sale as any, ret.processedBy)), width };
  if (format === 'html') res.type('html').send(renderReceiptHtml(t, note.sale, ctx));
  else if (format === 'text') res.type('text').send(renderReceiptText(t, note.sale, ctx));
  else res.json({ data: { base64: renderReceiptEscPos(t, note.sale, { ...ctx, openDrawer: ret.refundMethod === 'cash' }).toString('base64') } });
});

/** Sends a receipt by SMS/email in the background (never blocks checkout). */
router.post('/sales/:id/send-receipt', requirePermission('sales.read'), async (req, res) => {
  const body = parse(z.object({ sms: z.string().max(30).optional(), email: z.string().email().optional() }), req.body);
  const sale = await Sale.findById(idParam(req.params.id)).lean();
  if (!sale) throw notFound('Sale');
  const tenant = (await Tenant.findById(req.tenant!._id).lean())!;
  const currency = tenant.settings?.currency ?? 'KES';
  const data = {
    business: tenant.name, number: receiptDisplayNumber(sale.number), total: formatMoney(sale.totalCents, currency), paid: formatMoney(sale.paidCents, currency),
    footer: tenant.settings?.receiptFooter ?? '', customer: 'Customer', receiptText: renderReceiptText(tenant as any, sale as any, await receiptContext(tenant as any, sale)),
  };
  const results: Record<string, unknown> = {};
  if (body.sms && req.capabilities!.modules.includes('sms')) results.sms = await notify({ channel: 'sms', to: body.sms, templateKey: 'receipt', data, dedupeKey: `receipt:${sale._id}:${body.sms}`, ref: { type: 'Sale', id: sale._id } });
  if (body.email && req.capabilities!.modules.includes('email')) results.email = await notify({ channel: 'email', to: body.email, templateKey: 'receipt', data, dedupeKey: `receipt:${sale._id}:${body.email}`, ref: { type: 'Sale', id: sale._id } });
  res.status(202).json({ data: results });
});

// ---- shifts ----
router.get('/shifts', requirePermission('shifts.open'), async (req, res) => {
  const q = parse(pagination.extend({ status: z.enum(['open', 'closed']).optional(), tillId: objectId.optional() }), req.query);
  const scope: Record<string, unknown> = {};
  if (!can(req, 'shifts.manage')) scope.userId = req.auth!.userId;
  if (q.tillId) scope.tillId = q.tillId;
  const filter: Record<string, unknown> = { ...scope };
  if (q.status) filter.status = q.status;
  const [rows, total, openShifts] = await Promise.all([
    Shift.find(filter).sort({ openedAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    Shift.countDocuments(filter),
    Shift.find({ ...scope, status: 'open' }, { openedAt: 1 }).lean(),
  ]);
  const timezone = req.tenant?.settings?.timezone ?? 'Africa/Nairobi';
  const today = documentDate(new Date(), timezone);
  const overdueIds = new Set(openShifts.filter((shift) => documentDate(new Date(shift.openedAt), timezone) < today).map((shift) => String(shift._id)));
  const userIds = [...new Set(rows.map((shift) => String(shift.userId)))];
  const users = await User.find({ _id: { $in: userIds } }, { name: 1 }).lean();
  const names = new Map(users.map((user) => [String(user._id), user.name]));
  const blind = checkoutRulesOf(req).shifts.blindClose && !can(req, 'shifts.manage');
  const data = rows.map((shift) => {
    const visible = blind ? (({ expectedCashCents: _e, varianceCents: _v, ...rest }) => rest)(shift) : shift;
    return { ...visible, openedByName: names.get(String(shift.userId)) ?? 'Unknown user', overdueOpen: overdueIds.has(String(shift._id)) };
  });
  res.json({ data, total, page: q.page, limit: q.limit, overdueOpenCount: overdueIds.size, businessDate: today });
});

router.get('/shifts/current', requirePermission('shifts.open'), async (req, res) => {
  const { tillId } = parse(z.object({ tillId: objectId }), req.query);
  const shift = await Shift.findOne({ tillId, status: 'open' }).lean();
  res.json({ data: shift });
});

router.post('/shifts', requirePermission('shifts.open'), async (req, res) => {
  const body = parse(z.object({ tillId: objectId, openingFloatCents: positiveCents.default(0), denominations: z.record(z.string(), z.number().int().nonnegative()).optional() }), req.body);
  res.status(201).json({ data: await openShift(req, body.tillId, body.openingFloatCents, body.denominations) });
});

router.get('/shifts/:id/summary', requirePermission('shifts.open'), async (req, res) => {
  const summary = await shiftSummary(idParam(req.params.id));
  if (!can(req, 'shifts.manage') && String(summary.shift.userId) !== String(req.auth!.userId)) throw notFound('Shift');
  // Shown even in blind mode: the till only learns that a cash pickup is due, not the amount.
  const max = checkoutRulesOf(req).shifts.maxCashInDrawerCents;
  res.json({ data: { ...hideExpected(req, summary), pickupDue: summary.shift.status === 'open' && max > 0 && summary.expectedCashCents > max } });
});

/** Printable shift report (X while open, Z once closed), with the note-and-coin counts. */
router.get('/shifts/:id/report', requirePermission('shifts.open'), async (req, res) => {
  const summary = hideExpected(req, await shiftSummary(idParam(req.params.id))) as any;
  const sh = summary.shift;
  if (!can(req, 'shifts.manage') && String(sh.userId) !== String(req.auth!.userId)) throw notFound('Shift');
  const tenant: any = await runAsPlatform(() => Tenant.findById(req.tenant!._id, { name: 1, settings: 1 }).lean());
  const cur = tenant?.settings?.currency ?? 'KES';
  const m = (c?: number | null) => (c === undefined || c === null ? '—' : formatMoney(c, cur));
  const [till, cashier] = await Promise.all([Till.findById(sh.tillId, { name: 1 }).lean(), User.findById(sh.userId, { name: 1 }).lean()]);
  const list = denominationsFor(cur) ?? [];
  const esc = (x: string) => x.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  const countTable = (counts: Record<string, number> | undefined, title: string) => {
    if (!counts) return '';
    const rows = list.filter((d) => counts[d.key]).map((d) => `<tr><td>${d.kind === 'note' ? 'Note' : 'Coin'} ${esc(m(d.valueCents))}</td><td class="r">× ${counts[d.key]}</td><td class="r">${esc(m(d.valueCents * counts[d.key]!))}</td></tr>`).join('');
    return `<h3>${title}</h3><table>${rows || '<tr><td>None</td></tr>'}<tr class="t"><td>Total</td><td></td><td class="r">${esc(m(denominationTotalCents(counts, list)))}</td></tr></table>`;
  };
  const kv = (k: string, v: string) => `<tr><td>${esc(k)}</td><td class="r">${esc(v)}</td></tr>`;
  const closed = sh.status === 'closed';
  res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><title>${closed ? 'Z' : 'X'} report ${esc(sh.number)}</title><style>
    @page{size:80mm auto;margin:4mm}body{width:72mm;margin:0 auto;font:12px/1.4 ui-monospace,Menlo,Consolas,monospace;color:#000}
    h1{font-size:15px;text-align:center;margin:0}h2{font-size:12px;text-align:center;margin:2px 0 8px;font-weight:400}h3{font-size:12px;margin:10px 0 2px;border-bottom:1px dashed #000}
    table{width:100%;border-collapse:collapse}td{padding:1px 0}.r{text-align:right}.t td{border-top:1px solid #000;font-weight:700}
  </style></head><body><h1>${esc(tenant?.name ?? '')}</h1><h2>${closed ? 'Z REPORT (shift closed)' : 'X REPORT (shift open)'}</h2>
  <table>${kv('Shift', sh.number)}${kv('Till', till?.name ?? '')}${kv('Cashier', cashier?.name ?? '')}${kv('Opened', new Date(sh.openedAt).toLocaleString('en-KE'))}${closed ? kv('Closed', new Date(sh.closedAt).toLocaleString('en-KE')) : ''}</table>
  <h3>Sales</h3><table>${kv('Sales', `${summary.sales.count} · ${m(summary.sales.totalCents)}`)}${kv('Discounts', m(summary.sales.discountCents))}${kv('Tax', m(summary.sales.taxCents))}${kv('Voids', `${summary.voids.count} · ${m(summary.voids.totalCents)}`)}</table>
  <h3>Payments</h3><table>${Object.entries(summary.paymentsByMethod ?? {}).map(([k, v]: any) => kv(k, m(v.totalCents))).join('') || kv('None', '')}</table>
  <h3>Cash</h3><table>${kv('Opening float', m(sh.openingFloatCents))}${summary.cashMovements?.drop ? kv(`Cash drops (${summary.cashMovements.drop.count})`, m(Math.abs(summary.cashMovements.drop.totalCents))) : ''}${summary.blind ? '' : kv('Expected in drawer', m(summary.expectedCashCents ?? sh.expectedCashCents))}${closed ? kv('Counted', m(sh.countedCashCents)) : ''}${closed && !summary.blind ? kv('Difference', m(sh.varianceCents)) : ''}</table>
  ${countTable(sh.openingDenominations, 'Opening float count')}${countTable(sh.denominations, 'Closing cash count')}
  ${sh.notes ? `<h3>Notes</h3><p>${esc(sh.notes)}</p>` : ''}<p style="margin-top:14px">Cashier signature: ____________</p><p>Supervisor signature: ____________</p></body></html>`);
});

/** Detailed A4 shift document with products and prices; the separate X/Z report remains the compact till report. */
router.get('/shifts/:id/detail-report', requirePermission('shifts.open'), async (req, res) => {
  const summary: any = hideExpected(req, await shiftSummary(idParam(req.params.id)));
  const sh = summary.shift;
  if (!can(req, 'shifts.manage') && String(sh.userId) !== String(req.auth!.userId)) throw notFound('Shift');
  const tenant: any = await runAsPlatform(() => Tenant.findById(req.tenant!._id, { name: 1, settings: 1 }).lean());
  const currency = tenant?.settings?.currency ?? 'KES';
  const m = (c?: number | null) => c === undefined || c === null ? '—' : formatMoney(c, currency);
  const esc = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
  const [till, cashier] = await Promise.all([Till.findById(sh.tillId, { name: 1 }).lean(), User.findById(sh.userId, { name: 1 }).lean()]);
  const kv = (key: string, value: string) => `<tr><th>${esc(key)}</th><td>${esc(value)}</td></tr>`;
  const productRows = (summary.products ?? []).map((product: any) => `<tr><td>${esc(product.name ?? 'Product')}${product.sku ? `<small>${esc(product.sku)}</small>` : ''}</td><td>${esc(product.unitCode ?? '')}</td><td class="n">${esc(String(product.qty ?? 0))}</td><td class="n">${esc(m(product.unitPriceCents))}</td><td class="n">${esc(m(product.discountCents))}</td><td class="n">${esc(m(product.taxCents))}</td><td class="n">${esc(m(product.totalCents))}</td></tr>`).join('');
  const paymentRows = Object.entries(summary.paymentsByMethod ?? {}).map(([method, value]: any) => `<tr><td>${esc(method.replaceAll('_', ' '))}</td><td class="n">${value.count}</td><td class="n">${esc(m(value.totalCents))}</td></tr>`).join('');
  const refundRows = (summary.refunds ?? []).map((refund: any) => `<tr><td>${esc(String(refund._id ?? 'other').replaceAll('_', ' '))}</td><td class="n">${esc(m(refund.total))}</td></tr>`).join('');
  const movementRows = Object.entries(summary.cashMovements ?? {}).map(([type, value]: any) => `<tr><td>${esc(type.replaceAll('_', ' '))}</td><td class="n">${value.count}</td><td class="n">${esc(m(value.totalCents))}</td></tr>`).join('');
  const closed = sh.status === 'closed';
  res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><title>Shift details ${esc(sh.number)}</title><style>
    @page{size:A4;margin:12mm}*{box-sizing:border-box}body{font:10pt/1.4 Arial, sans-serif;color:#172033;margin:0}h1{font-size:20pt;margin:0;color:#1f3b57}h2{font-size:13pt;margin:18px 0 6px;color:#1f3b57}.muted{color:#65748b}.head{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:3px solid #1f3b57;padding-bottom:12px}.right{text-align:right}.meta{width:100%;border-collapse:collapse;margin-top:12px}.meta th,.meta td{border-bottom:1px solid #dfe5ec;text-align:left;padding:5px 8px}.meta th{width:22%;color:#65748b;font-weight:600}.meta td{width:28%}.stats{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:12px 0}.stat{border:1px solid #dfe5ec;border-radius:5px;padding:8px}.stat b{display:block;font-size:12pt;margin-top:2px}table.items,table.payments,table.moves{width:100%;border-collapse:collapse}th,td{padding:6px;border-bottom:1px solid #dfe5ec;text-align:left}thead{display:table-header-group}thead th{background:#1f3b57;color:white;font-weight:700}.n{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}small{display:block;color:#65748b}.signatures{display:flex;gap:30px;margin-top:38px}.signatures div{flex:1;border-top:1px solid #8993a1;padding-top:5px;color:#65748b}@media print{tr{break-inside:avoid}h2{break-after:avoid}}
  </style></head><body><header class="head"><div><h1>${esc(tenant?.name ?? 'Afey POS')}</h1><div class="muted">Detailed shift activity</div></div><div class="right"><strong>${esc(sh.number)}</strong><div>${closed ? 'Closed shift' : 'Open shift'}</div></div></header>
  <table class="meta"><tbody>${kv('Till', till?.name ?? '')}${kv('Opened by', cashier?.name ?? '')}${kv('Opened', new Date(sh.openedAt).toLocaleString('en-KE', { timeZone: tenant?.settings?.timezone ?? 'Africa/Nairobi' }))}${kv('Closed', sh.closedAt ? new Date(sh.closedAt).toLocaleString('en-KE', { timeZone: tenant?.settings?.timezone ?? 'Africa/Nairobi' }) : 'Still open')}</tbody></table>
  <div class="stats"><div class="stat">Sales<b>${summary.sales.count}</b></div><div class="stat">Sales total<b>${esc(m(summary.sales.totalCents))}</b></div><div class="stat">Discounts<b>${esc(m(summary.sales.discountCents))}</b></div><div class="stat">Voids<b>${summary.voids.count} · ${esc(m(summary.voids.totalCents))}</b></div></div>
  <h2>Products sold</h2><table class="items"><thead><tr><th>Product / SKU</th><th>Unit</th><th class="n">Quantity</th><th class="n">Unit price</th><th class="n">Discount</th><th class="n">Tax</th><th class="n">Total</th></tr></thead><tbody>${productRows || '<tr><td colspan="7">No product lines were recorded.</td></tr>'}</tbody><tfoot><tr><th colspan="6">Product total</th><th class="n">${esc(m((summary.products ?? []).reduce((total: number, product: any) => total + (product.totalCents ?? 0), 0)))}</th></tr></tfoot></table>
  <h2>Payments</h2><table class="payments"><thead><tr><th>Method</th><th class="n">Count</th><th class="n">Amount</th></tr></thead><tbody>${paymentRows || '<tr><td colspan="3">No payments recorded.</td></tr>'}</tbody></table>
  <h2>Refunds</h2><table class="payments"><thead><tr><th>Method</th><th class="n">Amount</th></tr></thead><tbody>${refundRows || '<tr><td colspan="2">No refunds recorded.</td></tr>'}</tbody></table>
  <h2>Cash movements</h2><table class="moves"><thead><tr><th>Type</th><th class="n">Count</th><th class="n">Amount</th></tr></thead><tbody>${movementRows || '<tr><td colspan="3">No cash movements recorded.</td></tr>'}</tbody></table>
  ${summary.blind ? '' : `<p><strong>Expected cash:</strong> ${esc(m(summary.expectedCashCents))}${closed ? ` · <strong>Counted:</strong> ${esc(m(sh.countedCashCents))} · <strong>Variance:</strong> ${esc(m(sh.varianceCents))}` : ''}</p>`}
  ${sh.notes ? `<h2>Notes</h2><p>${esc(sh.notes)}</p>` : ''}<div class="signatures"><div>Cashier signature</div><div>Supervisor signature</div></div><script>window.onload=()=>window.print()</script></body></html>`);
});

router.post('/shifts/:id/cash', requirePermission('cash.movement'), async (req, res) => {
  const body = parse(z.object({ type: z.enum(['cash_in', 'cash_out']), amountCents: positiveCents.refine((v) => v > 0), reason: z.string().trim().min(2).max(200) }), req.body);
  res.status(201).json({ data: await recordCashMovement(req, idParam(req.params.id), body.type, body.amountCents, body.reason) });
});

/** Cash drop to the safe or office during the shift: supervisor approval (card, fingerprint or PIN) every time. */
router.post('/shifts/:id/drop', requirePermission('cash.movement'), async (req, res) => {
  const body = parse(z.object({ amountCents: positiveCents.refine((v) => v > 0, 'Enter the amount'), overrideToken: z.string().max(2000).optional(), note: z.string().trim().max(200).optional(), denominations: z.record(z.string(), z.number().int().nonnegative()).optional() }), req.body);
  const m = await recordCashDrop(req, idParam(req.params.id), body.amountCents, body.overrideToken, body.note, body.denominations);
  const supervisor = await User.findById(m.supervisorId, { name: 1 }).lean();
  res.status(201).json({ data: { ...m.toObject(), amountCents: -m.amountCents, supervisorName: supervisor?.name ?? null } });
});

router.post('/shifts/:id/close', requirePermission('shifts.open'), async (req, res) => {
  const body = parse(z.object({ countedCashCents: positiveCents, notes: z.string().max(500).optional(), denominations: z.record(z.string(), z.number().int().nonnegative()).optional(), overrideToken: z.string().max(2000).optional() }), req.body);
  const result = await closeShift(req, idParam(req.params.id), body.countedCashCents, body.notes, body.denominations, body.overrideToken);
  emitToTenant(req.tenant!._id, 'shift.closed', { id: result.shift._id, varianceCents: result.shift.varianceCents });
  res.json({ data: hideExpected(req, result) });
});

/**
 * Items taken off a sale before payment (deleted, quantity lowered, or the whole sale cleared). Always
 * recorded for loss prevention; when Checkout rules require it, a supervisor's single-use approval is consumed.
 */
router.post('/pos/item-removals', requirePermission('sales.create'), async (req, res) => {
  const body = parse(z.object({
    tillId: objectId,
    kind: z.enum(['remove', 'reduce', 'clear']),
    lines: z.array(z.object({ productId: objectId, name: z.string().max(200), qty: z.number().positive(), amountCents: z.number().int().min(0) })).min(1).max(500),
    overrideToken: z.string().max(2000).optional(),
  }), req.body);
  const rules = checkoutRulesOf(req).items;
  const needs = body.kind === 'clear' ? rules.clearNeedsApproval : body.kind === 'reduce' ? rules.reduceQtyNeedsApproval : rules.removeNeedsApproval;
  let approvedBy: string | null = null;
  if (needs && !can(req, 'sales.items.remove')) {
    approvedBy = await consumeOverride(body.overrideToken, 'sales.items.remove', String(req.tenant!._id), String(req.auth!.userId));
    if (!approvedBy) throw new AppError(403, 'OVERRIDE_REQUIRED', `Supervisor approval required: ${body.kind === 'clear' ? 'clear the sale' : 'remove an item'}`, { permission: 'sales.items.remove' });
  }
  const till = await Till.findById(body.tillId, { code: 1, branchId: 1 }).lean();
  if (!till) throw notFound('Till');
  assertBranchAccess(req, till.branchId);
  await audit(req, {
    action: body.kind === 'clear' ? 'pos.sale_cleared' : 'pos.item_removed', entity: 'Till', entityId: till._id,
    details: { kind: body.kind, till: till.code, lines: body.lines, amountCents: body.lines.reduce((a, l) => a + l.amountCents, 0), ...(approvedBy ? { approvedBy } : {}) },
  });
  res.status(201).json({ data: { ok: true, approved: Boolean(approvedBy) } });
});

export const salesRoutes = router;

/** A4 tax invoice for a sale (credit/wholesale customers). */
router.get('/sales/:id/invoice', requirePermission('sales.read'), async (req, res) => {
  const sale = await Sale.findById(idParam(req.params.id)).lean();
  if (!sale) throw notFound('Sale');
  const tenant = (await Tenant.findById(req.tenant!._id).lean())!;
  const customer = sale.customerId ? await Customer.findById(sale.customerId).lean() : null;
  const cur = tenant.settings?.currency ?? 'KES';
  const displayNumber = receiptDisplayNumber(sale.number);
  const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const rows = sale.lines.map((l) => `<tr><td>${esc(l.sku)}</td><td>${esc(l.name)}</td><td class="r">${esc(l.qty)} ${esc(l.unitCode)}</td><td class="r">${esc(formatMoney(l.unitPriceCents ?? 0, cur))}</td><td class="r">${esc((l.taxRateBp ?? 0) / 100)}%</td><td class="r">${esc(formatMoney(l.totalCents ?? 0, cur))}</td></tr>`).join('');
  res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><title>Invoice ${esc(displayNumber)}</title><style>body{font:13px system-ui,sans-serif;margin:24px}table{width:100%;border-collapse:collapse;margin-top:16px}td,th{border-bottom:1px solid #ddd;padding:6px;text-align:left}.r{text-align:right}@media print{button{display:none}}</style></head><body>
  <div style="display:flex;justify-content:space-between"><div><h1 style="margin:0">${esc(tenant.name)}</h1><div>${esc(tenant.settings?.taxPin ? 'PIN ' + tenant.settings.taxPin : '')}</div><div>${esc(tenant.contact?.phone ?? '')}</div></div>
  <div style="text-align:right"><h2 style="margin:0">TAX INVOICE</h2><div>${esc(displayNumber)}</div><div>${esc(new Date(sale.completedAt).toLocaleDateString('en-KE'))}</div>${sale.dueDate ? `<div>Due ${esc(new Date(sale.dueDate).toLocaleDateString('en-KE'))}</div>` : ''}</div></div>
  <p><strong>Bill to:</strong> ${esc(customer?.name ?? 'Cash customer')}${customer?.taxPin ? ` · PIN ${esc(customer.taxPin)}` : ''}${customer?.address ? `<br>${esc(customer.address)}` : ''}</p>
  <table><thead><tr><th>SKU</th><th>Item</th><th class="r">Qty</th><th class="r">Price</th><th class="r">VAT</th><th class="r">Amount</th></tr></thead><tbody>${rows}</tbody></table>
  <p class="r">Discounts: ${esc(formatMoney(sale.discountCents, cur))}<br>Tax: ${esc(formatMoney(sale.taxCents, cur))}<br><strong>Total: ${esc(formatMoney(sale.totalCents, cur))}</strong><br>Paid: ${esc(formatMoney(sale.paidCents, cur))}<br>On account: ${esc(formatMoney(sale.creditCents, cur))}</p>
  <p style="color:#555">This invoice is generated by Afey POS. Fiscal (KRA eTIMS) submission is not performed by Afey POS.</p><button onclick="print()">Print</button></body></html>`);
});
