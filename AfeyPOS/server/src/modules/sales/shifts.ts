import type { Request } from 'express';
import { Types } from 'mongoose';
import { Branch, CashMovement, Sale, SaleReturn, Shift, Till } from '../../models/index.js';
import { withTransaction } from '../../db/connection.js';
import { AppError, forbidden, notFound } from '../../lib/errors.js';
import { nextDailyDocumentNumber, nextDocumentNumber } from '../../lib/numbering.js';
import { audit } from '../../lib/audit.js';
import { assertBranchAccess, can } from '../../http/auth.js';
import { denominationTotalCents, denominationsFor, mergeCheckoutRules } from '@afeypos/shared';
import { consumeOverride } from '../auth/routes.js';
import { assertWarehouseOwned } from '../sync/ownership.js';

export const checkoutRulesOf = (req: Request) => mergeCheckoutRules(req.tenant!.settings?.checkoutRules, req.tenant!.settings ?? {});

/** A note-and-coin count must use this currency's denominations and add up to the amount given. */
export function checkCount(req: Request, amountCents: number, counts: Record<string, number> | undefined, what: string) {
  if (!counts) return;
  const list = denominationsFor(req.tenant!.settings?.currency);
  if (!list) return;
  const unknown = Object.keys(counts).filter((k) => !list.some((d) => d.key === k));
  if (unknown.length) throw new AppError(400, 'BAD_COUNT', `Unknown notes or coins: ${unknown.join(', ')}`);
  const total = denominationTotalCents(counts, list);
  if (total !== amountCents) throw new AppError(400, 'COUNT_MISMATCH', `The notes and coins add up to ${(total / 100).toFixed(2)}, not the ${what} of ${(amountCents / 100).toFixed(2)}`);
}

export async function openShift(req: Request, tillId: Types.ObjectId, openingFloatCents: number, openingDenominations?: Record<string, number>) {
  checkCount(req, openingFloatCents, openingDenominations, 'opening float');
  const till = await Till.findOne({ _id: tillId, active: true });
  if (!till) throw notFound('Till');
  const branch = await Branch.findById(till.branchId, { code: 1 }).lean();
  if (!branch) throw notFound('Branch');
  assertBranchAccess(req, till.branchId);
  // Branch servers sell only from their own branch's tills (the stock of other branches is read-only here).
  await assertWarehouseOwned(till.warehouseId);
  const rules = checkoutRulesOf(req).shifts;
  if (openingFloatCents < rules.minOpeningFloatCents) throw new AppError(422, 'FLOAT_TOO_LOW', `The opening float must be at least ${(rules.minOpeningFloatCents / 100).toFixed(2)}`);
  if (rules.oneOpenShiftPerCashier) {
    const other = await Shift.findOne({ userId: req.auth!.userId, status: 'open' }, { number: 1, tillId: 1 }).lean();
    if (other) {
      const t = await Till.findById(other.tillId, { name: 1 }).lean();
      throw new AppError(409, 'SHIFT_OPEN_ELSEWHERE', `You already have shift ${other.number} open${t ? ` on ${t.name}` : ''}. Close it first.`);
    }
  }
  try {
    return await withTransaction(async () => {
      const number = await nextDailyDocumentNumber('shift', 'SHF', branch.code, new Date(), req.tenant?.settings?.timezone ?? 'Africa/Nairobi');
      const [shift] = await Shift.create([{ number, tillId, branchId: till.branchId, userId: req.auth!.userId, openingFloatCents, openingDenominations }]);
      if (openingFloatCents > 0) await CashMovement.create([{ shiftId: shift._id, tillId, type: 'float', amountCents: openingFloatCents, userId: req.auth!.userId, reason: 'Opening float' }]);
      await audit(req, { action: 'shift.opened', entity: 'Shift', entityId: shift._id, details: { till: till.code, openingFloatCents } });
      return shift;
    });
  } catch (err: any) {
    if (err?.code === 11000 && err?.keyPattern?.tillId) throw new AppError(409, 'SHIFT_ALREADY_OPEN', 'This till already has an open shift');
    throw err;
  }
}

/** Expected-versus-actual summary for a shift (X report while open, Z report when closed). */
export async function shiftSummary(shiftId: Types.ObjectId) {
  const shift = await Shift.findById(shiftId).lean();
  if (!shift) throw notFound('Shift');
  const [cash] = await CashMovement.aggregate([{ $match: { shiftId: shift._id } }, { $group: { _id: null, total: { $sum: '$amountCents' } } }]);
  const byType = await CashMovement.aggregate([{ $match: { shiftId: shift._id } }, { $group: { _id: '$type', total: { $sum: '$amountCents' }, count: { $sum: 1 } } }]);
  const byMethod = await Sale.aggregate([
    { $match: { shiftId: shift._id, status: { $ne: 'voided' } } },
    { $unwind: '$payments' },
    { $group: { _id: '$payments.method', total: { $sum: '$payments.amountCents' }, count: { $sum: 1 } } },
  ]);
  const products = await Sale.aggregate([
    { $match: { shiftId: shift._id, status: { $ne: 'voided' } } },
    { $unwind: '$lines' },
    { $group: {
      _id: { productId: '$lines.productId', sku: '$lines.sku', name: '$lines.name', unitCode: '$lines.unitCode', unitPriceCents: '$lines.unitPriceCents' },
      qty: { $sum: '$lines.qty' },
      baseQty: { $sum: { $ifNull: ['$lines.baseQty', '$lines.qty'] } },
      discountCents: { $sum: { $add: [{ $ifNull: ['$lines.discountCents', 0] }, { $ifNull: ['$lines.cartDiscountCents', 0] }] } },
      taxCents: { $sum: { $ifNull: ['$lines.taxCents', 0] } },
      totalCents: { $sum: { $ifNull: ['$lines.totalCents', 0] } },
      lineCount: { $sum: 1 },
    } },
    { $sort: { '_id.name': 1, '_id.unitCode': 1, '_id.unitPriceCents': 1 } },
    { $project: { _id: 0, productId: '$_id.productId', sku: '$_id.sku', name: '$_id.name', unitCode: '$_id.unitCode', unitPriceCents: '$_id.unitPriceCents', qty: 1, baseQty: 1, discountCents: 1, taxCents: 1, totalCents: 1, lineCount: 1 } },
  ]);
  const [sales] = await Sale.aggregate([
    { $match: { shiftId: shift._id, status: { $ne: 'voided' } } },
    { $group: { _id: null, count: { $sum: 1 }, total: { $sum: '$totalCents' }, discounts: { $sum: '$discountCents' }, tax: { $sum: '$taxCents' } } },
  ]);
  const [voids] = await Sale.aggregate([{ $match: { shiftId: shift._id, status: 'voided' } }, { $group: { _id: null, count: { $sum: 1 }, total: { $sum: '$totalCents' } } }]);
  const [refunds] = await SaleReturn.aggregate([{ $match: { shiftId: shift._id, isVoid: { $ne: true } } }, { $group: { _id: '$refundMethod', total: { $sum: '$refundCents' } } }]);
  const expectedCashCents = cash?.total ?? 0;
  return {
    shift,
    expectedCashCents,
    cashMovements: Object.fromEntries(byType.map((r) => [r._id, { totalCents: r.total, count: r.count }])),
    paymentsByMethod: Object.fromEntries(byMethod.map((r) => [r._id, { totalCents: r.total, count: r.count }])),
    products,
    sales: { count: sales?.count ?? 0, totalCents: sales?.total ?? 0, discountCents: sales?.discounts ?? 0, taxCents: sales?.tax ?? 0 },
    voids: { count: voids?.count ?? 0, totalCents: voids?.total ?? 0 },
    refunds,
  };
}

export async function recordCashMovement(req: Request, shiftId: Types.ObjectId, type: 'cash_in' | 'cash_out', amountCents: number, reason: string) {
  const shift = await Shift.findOne({ _id: shiftId, status: 'open' });
  if (!shift) throw new AppError(409, 'SHIFT_NOT_OPEN', 'Shift is not open');
  if (String(shift.userId) !== String(req.auth!.userId) && !can(req, 'shifts.manage')) throw forbidden('Not your shift');
  const [m] = await CashMovement.create([{ shiftId, tillId: shift.tillId, type, amountCents: type === 'cash_out' ? -amountCents : amountCents, reason, userId: req.auth!.userId }]);
  await audit(req, { action: `shift.${type}`, entity: 'Shift', entityId: shiftId, details: { amountCents, reason } });
  return m;
}

/**
 * Cash drop: cash taken from the drawer to the safe or the office during the shift. Always needs a supervisor
 * (card, fingerprint or PIN), never more than the cash in the drawer; it lowers the expected cash and is
 * numbered, recorded and audited with who approved it.
 */
export async function recordCashDrop(req: Request, shiftId: Types.ObjectId, amountCents: number, overrideToken: string | undefined, note?: string, denominations?: Record<string, number>) {
  return withTransaction(async () => {
    const shift = await Shift.findOne({ _id: shiftId, status: 'open' });
    if (!shift) throw new AppError(409, 'SHIFT_NOT_OPEN', 'Shift is not open');
    if (String(shift.userId) !== String(req.auth!.userId) && !can(req, 'shifts.manage')) throw forbidden('Not your shift');
    const supervisorId = await consumeOverride(overrideToken, 'shifts.manage', String(req.tenant!._id), String(req.auth!.userId));
    if (!supervisorId) throw new AppError(403, 'OVERRIDE_REQUIRED', 'Supervisor approval required: cash drop', { permission: 'shifts.manage' });
    if (denominations) checkCount(req, amountCents, denominations, 'cash drop');
    const summary = await shiftSummary(shift._id);
    if (amountCents > summary.expectedCashCents) throw new AppError(422, 'DROP_MORE_THAN_DRAWER', 'That is more than the cash in the drawer');
    const number = await nextDocumentNumber('cashdrop', 'DRP');
    const [m] = await CashMovement.create([{ shiftId, tillId: shift.tillId, type: 'drop', amountCents: -amountCents, reason: note || 'Cash drop', userId: req.auth!.userId, supervisorId: new Types.ObjectId(supervisorId), number, denominations }]);
    await audit(req, { action: 'shift.cash_drop', entity: 'Shift', entityId: shiftId, supervisorId, details: { number, amountCents, note: note ?? null, tillId: shift.tillId ? String(shift.tillId) : null } });
    return m;
  });
}

export async function closeShift(req: Request, shiftId: Types.ObjectId, countedCashCents: number, notes?: string, denominations?: Record<string, number>, overrideToken?: string) {
  const rules = checkoutRulesOf(req).shifts;
  checkCount(req, countedCashCents, denominations, 'counted cash');
  return withTransaction(async () => {
    const shift = await Shift.findOne({ _id: shiftId, status: 'open' });
    if (!shift) throw new AppError(409, 'SHIFT_NOT_OPEN', 'Shift is not open');
    if (String(shift.userId) !== String(req.auth!.userId) && !can(req, 'shifts.manage')) throw forbidden('Only the shift owner or a manager can close this shift');
    let approvedBy: string | null = null;
    if (rules.closeNeedsApproval && !can(req, 'shifts.manage')) {
      approvedBy = await consumeOverride(overrideToken, 'shifts.manage', String(req.tenant!._id), String(req.auth!.userId));
      if (!approvedBy) throw new AppError(403, 'OVERRIDE_REQUIRED', 'Supervisor approval required: close the shift', { permission: 'shifts.manage' });
    }
    const summary = await shiftSummary(shift._id);
    shift.status = 'closed';
    shift.closedAt = new Date();
    shift.closedBy = req.auth!.userId;
    shift.expectedCashCents = summary.expectedCashCents;
    shift.countedCashCents = countedCashCents;
    shift.varianceCents = countedCashCents - summary.expectedCashCents;
    shift.totalsByMethod = summary.paymentsByMethod;
    shift.salesCount = summary.sales.count;
    shift.salesTotalCents = summary.sales.totalCents;
    shift.denominations = denominations;
    shift.notes = notes;
    await shift.save();
    await audit(req, { action: 'shift.closed', entity: 'Shift', entityId: shift._id, details: { expected: shift.expectedCashCents, counted: countedCashCents, variance: shift.varianceCents, ...(approvedBy ? { approvedBy } : {}) } });
    return { ...summary, shift: shift.toObject() };
  });
}

/** Blind close: cashiers see what they counted, never the expected cash or the variance. */
export function hideExpected<T extends Record<string, any>>(req: Request, summary: T): T {
  if (!checkoutRulesOf(req).shifts.blindClose || can(req, 'shifts.manage')) return summary;
  const { expectedCashCents: _e, cashMovements: _c, ...rest } = summary as any;
  const shift = rest.shift ? { ...rest.shift, expectedCashCents: undefined, varianceCents: undefined } : rest.shift;
  return { ...rest, shift, blind: true } as T;
}
