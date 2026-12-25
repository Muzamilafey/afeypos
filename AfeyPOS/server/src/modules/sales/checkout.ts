import type { Request } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { allocateProportionally, calculateTax, lineAmount, mergeCheckoutRules, paymentMethodAllowed, PAYMENT_METHOD_OPTIONS, pointsEarned, percentOf, PRICE_LISTS, roundQty, type Permission, type PriceListKey } from '@afeypos/shared';
import {
  OnlineOrder, CashMovement, Customer, IntegrationConfig, LedgerEntry, PaymentIntent, Product, Promotion, Sale, SalesDocument, SerialItem, Shift, Till, User, Branch,
} from '../../models/index.js';
import { withTransaction } from '../../db/connection.js';
import { AppError, badRequest, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { normalizePhone } from '../../lib/phone.js';
import { nextDocumentNumber, nextNumber } from '../../lib/numbering.js';
import { audit } from '../../lib/audit.js';
import { objectId, positiveCents, qty } from '../../http/validate.js';
import { assertBranchAccess, can } from '../../http/auth.js';
import { adjustReserved, applyMovement } from '../inventory/stock.js';
import { env } from '../../config/env.js';
import { quotePrice } from '../catalog/pricing.js';
import { resolveUnit } from '../catalog/units.js';
import { consumeOverride } from '../auth/routes.js';
import { changePoints, customerTier, programOf, spendVoucher } from '../loyalty/service.js';
import { queueSaleForEtims } from '../etims/service.js';
import { queueSaleForTims } from '../tims/service.js';
import { claimForSale } from '../terminals/service.js';
import { logger } from '../../lib/logger.js';

export const PAYMENT_METHODS = ['cash', 'mpesa', 'card', 'bank', 'credit', 'loyalty', 'voucher', 'gateway', 'other'] as const;

export const checkoutSchema = z.object({
  clientRequestId: z.string().min(8).max(100),
  tillId: objectId,
  customerId: objectId.optional(),
  /** The customer's phone, typed at the till (Checkout rules → Customer & loyalty decide what happens with it). */
  customerPhone: z.string().trim().max(20).optional(),
  priceList: z.enum(PRICE_LISTS).optional(),
  salesRepId: objectId.optional(),
  couponCode: z.string().trim().max(40).optional(),
  lines: z
    .array(
      z.object({
        productId: objectId,
        unitCode: z.string().max(20).optional(),
        qty,
        unitPriceCents: positiveCents.optional(),
        discountCents: positiveCents.optional(),
        discountBp: z.number().int().min(0).max(10000).optional(),
        serials: z.array(z.string().trim().min(1).max(80)).max(1000).optional(),
        batchNo: z.string().max(60).optional(),
        prescriptionRef: z.string().trim().max(100).optional(),
      }),
    )
    .min(1)
    .max(500),
  cartDiscountCents: positiveCents.default(0),
  payments: z
    .array(
      z.object({
        method: z.enum(PAYMENT_METHODS),
        amountCents: positiveCents,
        tenderedCents: positiveCents.optional(),
        reference: z.string().trim().max(100).optional(),
        paymentIntentId: objectId.optional(),
        /** Card paid on a connected bank card terminal (approved and verified by the terminal's status check). */
        terminalTransactionId: objectId.optional(),
      }),
    )
    .max(10)
    .default([]),
  ageVerified: z.boolean().optional(),
  /** Which KRA ETR device signs this sale (when the till may use more than one). */
  etimsConfigId: objectId.optional(),
  /** The one explicitly selected fiscal issuer. Kept separate from the legacy eTIMS-only field above. */
  fiscalConfigId: objectId.optional(),
  overrideToken: z.string().optional(),
  salesDocumentId: objectId.optional(),
  /** Completing an online order: the prices the customer was given are honoured. */
  onlineOrderId: objectId.optional(),
  notes: z.string().max(500).optional(),
});

export type CheckoutInput = z.infer<typeof checkoutSchema>;

/** Rejects age-restricted (liquor) sales outside the licensed hours configured for the business. */
export function assertRestrictedHours(hours: { start?: string; end?: string } | undefined, timezone: string, name: string, now = new Date()) {
  if (!hours?.start || !hours?.end) return;
  const local = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
  const inside = hours.start <= hours.end ? local >= hours.start && local < hours.end : local >= hours.start || local < hours.end;
  if (!inside) throw unprocessable(`${name} can only be sold between ${hours.start} and ${hours.end}`, 'OUTSIDE_LICENSED_HOURS');
}

/** Tracks permissions granted either directly or through a single-use supervisor override. */
export class Authorizer {
  overrides: { action: string; supervisorId: Types.ObjectId; at: Date }[] = [];
  private consumed: Record<string, string> = {};
  constructor(private req: Request, private overrideToken?: string) {}
  async require(perm: Permission, action: string) {
    if (can(this.req, perm)) return;
    if (this.consumed[perm]) return;
    if (!this.overrideToken) throw new AppError(403, 'OVERRIDE_REQUIRED', `Supervisor approval required: ${action}`, { permission: perm });
    const sup = await consumeOverride(this.overrideToken, perm, String(this.req.tenant!._id), String(this.req.auth!.userId));
    if (!sup) throw new AppError(403, 'OVERRIDE_REQUIRED', `Supervisor approval required: ${action}`, { permission: perm });
    this.consumed[perm] = sup;
    this.overrideToken = undefined;
    this.overrides.push({ action, supervisorId: new Types.ObjectId(sup), at: new Date() });
  }
}

/**
 * The customer behind a phone number: an existing one, or a new "walk-in" record created from it when the
 * rules allow, so loyalty points have an owner. Never creates one for a number that is already known.
 */
async function customerByPhone(phone: string, create: boolean, userId: unknown) {
  const found = await Customer.findOne({ phone, active: true });
  if (found || !create) return found;
  const [made] = await Customer.create([{ code: await nextNumber('customer', 'C', 5), name: `Customer ${phone.slice(-4)}`, phone, kind: 'retail', createdBy: userId }]);
  return made;
}

export async function checkout(req: Request, input: CheckoutInput) {
  const existing = await Sale.findOne({ clientRequestId: input.clientRequestId });
  if (existing) return { sale: existing, replay: true };
  try {
    const sale = await withTransaction(() => checkoutTx(req, input));
    // eTIMS state is added after creating the sale. Reload so the till can
    // refresh the receipt with the signed CU response when it arrives.
    const current = await Sale.findById(sale._id).lean();
    return { sale: current ?? sale, replay: false };
  } catch (err: any) {
    if (err?.code === 11000 && err?.keyPattern?.clientRequestId) {
      const dup = await Sale.findOne({ clientRequestId: input.clientRequestId });
      if (dup) return { sale: dup, replay: true };
    }
    throw err;
  }
}

async function checkoutTx(req: Request, input: CheckoutInput) {
  const promised = new Map<string, number>();
  if (input.onlineOrderId) {
    const order = await OnlineOrder.findById(input.onlineOrderId, { lines: 1 }).lean();
    for (const l of order?.lines ?? []) promised.set(String(l.productId), l.unitPriceCents!);
  }
  const tenant = req.tenant!;
  const settings = tenant.settings!;
  const caps = req.capabilities!;
  const userId = req.auth!.userId;
  const authz = new Authorizer(req, input.overrideToken);

  const dup = await Sale.findOne({ clientRequestId: input.clientRequestId });
  if (dup) return dup;

  const till = await Till.findOne({ _id: input.tillId, active: true });
  if (!till) throw notFound('Till');
  assertBranchAccess(req, till.branchId);
  const branch = await Branch.findById(till.branchId);

  let shift = null;
  const rules = mergeCheckoutRules(settings.checkoutRules, settings);
  const linkedDocument = input.salesDocumentId ? await SalesDocument.findById(input.salesDocumentId).lean() : null;
  const cashierOrder = linkedDocument?.type === 'sales_order' && linkedDocument.cashierDesk && linkedDocument.status === 'sent' ? linkedDocument : null;
  if (linkedDocument?.cashierDesk && !cashierOrder) {
    throw unprocessable('This cashier desk order has already been paid or is no longer waiting', 'CASHIER_ORDER_UNAVAILABLE');
  }
  const cashierOrderLineForInput: any[] = [];
  const program = programOf(settings);
  if (rules.shifts.required) {
    shift = await Shift.findOne({ tillId: till._id, status: 'open' });
    if (!shift) throw new AppError(409, 'SHIFT_REQUIRED', 'Open a shift on this till before selling');
    if (String(shift.userId) !== String(userId) && !can(req, 'shifts.manage')) throw forbidden('This till has a shift opened by another cashier');
  }

  // The phone number of whoever is buying: typed at the till, or taken from the M-Pesa payment used.
  const phoneRule = rules.customer.phone;
  const typedPhone = phoneRule === 'ask' || phoneRule === 'both' ? normalizePhone(input.customerPhone ?? '') : null;
  if (rules.customer.required && phoneRule !== 'off' && phoneRule !== 'mpesa' && !typedPhone && !input.customerId) {
    throw unprocessable('Enter the customer’s phone number for this sale', 'CUSTOMER_PHONE_REQUIRED');
  }
  if (input.customerPhone && !typedPhone && phoneRule !== 'off') throw badRequest('Enter a valid phone number, e.g. 0712345678');
  let customer = input.customerId ? await Customer.findOne({ _id: input.customerId, active: true }) : null;
  if (input.customerId && !customer) throw notFound('Customer');
  if (!customer && typedPhone && phoneRule !== 'off') customer = await customerByPhone(typedPhone, rules.customer.createFromPhone, userId);
  // A cashier-desk order keeps the price list it was submitted with, even if a saved POS cart
  // was opened on another price list or its selector was changed before payment.
  const priceList = (cashierOrder?.priceList as PriceListKey | undefined) ?? (input.priceList ?? (customer?.priceList as PriceListKey | undefined) ?? caps.checkout.defaultPriceList) as PriceListKey;
  if (!caps.priceLists.includes(priceList)) throw badRequest(`Price list ${priceList} is not enabled`);
  if (cashierOrder) {
    const wholesaleDeskEnabled = rules.pricing.wholesaleAtTill && rules.pricing.cashierDeskAtWholesale && caps.priceLists.includes('wholesale');
    if ((!rules.pricing.cashierDeskAtTill && !(wholesaleDeskEnabled && cashierOrder.priceList === 'wholesale')) || priceList !== cashierOrder.priceList) {
      throw unprocessable('This cashier order is no longer available', 'CASHIER_ORDER_UNAVAILABLE');
    }
    const orderSubtotal = cashierOrder.lines.reduce((sum, line) => sum + lineAmount(line.qty ?? 0, line.unitPriceCents ?? 0) - Math.min(line.discountCents ?? 0, lineAmount(line.qty ?? 0, line.unitPriceCents ?? 0)), 0);
    const appliedCartDiscount = Math.min(input.cartDiscountCents, Math.max(0, orderSubtotal));
    if (String(cashierOrder.customerId ?? '') !== String(customer?._id ?? '')
      || appliedCartDiscount !== (cashierOrder.cartDiscountCents ?? 0)
      || (input.couponCode ?? '') !== (cashierOrder.couponCode ?? '')
      || input.lines.length !== cashierOrder.lines.length) {
      throw unprocessable('The cashier order no longer matches this POS cart', 'CASHIER_ORDER_MISMATCH');
    }
    const matched = new Set<number>();
    for (const [lineIndex, line] of input.lines.entries()) {
      const i = cashierOrder.lines.findIndex((saved, index) => !matched.has(index)
        && String(saved.productId) === String(line.productId)
        && (saved.unitCode ?? '') === (line.unitCode ?? '')
        && roundQty(saved.qty ?? 0) === roundQty(line.qty));
      const saved = i >= 0 ? cashierOrder.lines[i]! : null;
      const appliedDiscount = saved ? Math.min(line.discountCents ?? 0, lineAmount(saved.qty ?? 0, saved.unitPriceCents ?? 0)) : 0;
      if (!saved || (saved.discountCents ?? 0) !== appliedDiscount) {
        throw unprocessable('The cashier order no longer matches this POS cart', 'CASHIER_ORDER_MISMATCH');
      }
      matched.add(i);
      cashierOrderLineForInput[lineIndex] = cashierOrder.lines[i];
    }
  } else if (!input.onlineOrderId && (rules.pricing.cashierDeskAtTill || (priceList === 'wholesale' && rules.pricing.wholesaleAtTill && rules.pricing.cashierDeskAtWholesale))) {
    throw unprocessable('This sale must be sent to the cashier desk before payment', 'CASHIER_DESK_REQUIRED');
  }
  // Wholesale chosen at the till (not the customer's own price list, nor a quotation/order already priced) follows the checkout rules.
  if (priceList === 'wholesale' && customer?.priceList !== 'wholesale' && (!input.salesDocumentId || (cashierOrder && rules.pricing.wholesaleNeedsApproval))) {
    if (!rules.pricing.wholesaleAtTill) throw unprocessable('Wholesale sales are turned off at the till (Settings → Checkout rules)', 'WHOLESALE_OFF');
    if (rules.pricing.wholesaleNeedsApproval) await authz.require('sales.price.override', 'sell at wholesale prices');
  }

  // ---- price every line ----
  const priced = [];
  let ageVerifiedBy: Types.ObjectId | undefined;
  for (const [lineIndex, l] of input.lines.entries()) {
    const product = await Product.findOne({ _id: l.productId, active: true });
    if (!product) throw notFound('Product');
    const unit = resolveUnit(product, l.unitCode);
    const lineQty = roundQty(l.qty);
    const baseQty = roundQty(lineQty * unit.factor);
    if (!Number.isInteger(lineQty) && !(product.allowFractional && caps.checkout.allowFractionalQty)) {
      throw badRequest(`${product.name} cannot be sold in fractional quantities`);
    }
    if (product.minOrderQty > 0 && baseQty < product.minOrderQty) {
      throw unprocessable(`${product.name} has a minimum order of ${product.minOrderQty} ${product.baseUnit}`, 'MIN_ORDER_QTY');
    }
    if (product.requiresPrescription && caps.modules.includes('prescriptions') && !l.prescriptionRef) {
      throw unprocessable(`${product.name} requires a prescription reference`, 'PRESCRIPTION_REQUIRED');
    }
    if (product.ageRestricted && caps.modules.includes('ageVerification')) {
      assertRestrictedHours(settings.restrictedSaleHours as { start?: string; end?: string } | undefined, settings.timezone ?? 'Africa/Nairobi', product.name);
      if (!input.ageVerified) throw unprocessable(`${product.name} is age-restricted: confirm the customer is ${product.minAge ?? 18} or older`, 'AGE_VERIFICATION_REQUIRED');
      ageVerifiedBy = userId;
    }
    if (rules.items.maxQtyPerLine > 0 && lineQty > rules.items.maxQtyPerLine) await authz.require('sales.qty.override', `${lineQty} × ${product.name} (limit ${rules.items.maxQtyPerLine} per line)`);
    const quote = await quotePrice({ product, unitCode: unit.code, qty: lineQty, priceList, customerId: customer?._id, branchId: till.branchId, couponCode: input.couponCode, wholesaleByQty: rules.pricing.wholesaleByQuantity });
    let unitPrice = quote.unitPriceCents;
    const savedOrderLine = cashierOrderLineForInput[lineIndex];
    if (savedOrderLine) {
      if (l.unitPriceCents !== undefined && l.unitPriceCents !== savedOrderLine.unitPriceCents) {
        throw unprocessable('The cashier order price was changed in the POS cart', 'CASHIER_ORDER_MISMATCH');
      }
      if (savedOrderLine.unitPriceCents !== quote.unitPriceCents) {
        const min = product.minPriceCents ? Math.round(product.minPriceCents * unit.factor) : 0;
        if (min && savedOrderLine.unitPriceCents! < min) await authz.require('prices.manage', `selling ${product.name} below its minimum price`);
        else await authz.require('sales.price.override', `price change on ${product.name}`);
      }
      unitPrice = savedOrderLine.unitPriceCents ?? unitPrice;
    } else if (l.unitPriceCents !== undefined && l.unitPriceCents !== unitPrice && promised.get(String(product._id)) === l.unitPriceCents) {
      unitPrice = l.unitPriceCents;
    } else if (l.unitPriceCents !== undefined && l.unitPriceCents !== unitPrice) {
      // Below the product's minimum price needs someone who sets prices (one approval covers it).
      const min = product.minPriceCents ? Math.round(product.minPriceCents * unit.factor) : 0;
      if (min && l.unitPriceCents < min) await authz.require('prices.manage', `selling ${product.name} below its minimum price`);
      else await authz.require('sales.price.override', `price change on ${product.name}`);
      unitPrice = l.unitPriceCents;
    }
    const gross = lineAmount(lineQty, unitPrice);
    let discount = l.discountCents ?? (l.discountBp ? percentOf(gross, l.discountBp) : 0);
    discount = Math.min(discount, gross);
    priced.push({ input: l, product, unit, lineQty, baseQty, quote, unitPrice, gross, discount });
  }

  const linesGross = priced.reduce((a, p) => a + p.gross, 0);
  const lineDiscounts = priced.reduce((a, p) => a + p.discount, 0);
  const cartDiscount = Math.min(input.cartDiscountCents, linesGross - lineDiscounts);
  const totalDiscount = lineDiscounts + cartDiscount;
  const universalLimitBp = rules.discounts.universalLimitBp;
  const overHardLine = priced.find((p) => p.gross > 0 && p.discount * 10000 > p.gross * universalLimitBp);
  if (overHardLine || (linesGross > 0 && totalDiscount * 10000 > linesGross * universalLimitBp)) {
    throw unprocessable(`Discounts cannot exceed the universal maximum of ${universalLimitBp / 100}%`, 'UNIVERSAL_DISCOUNT_LIMIT');
  }
  const cartShares = allocateProportionally(cartDiscount, priced.map((p) => p.gross - p.discount));
  const overHardCombinedLine = priced.find((p, i) => p.gross > 0 && (p.discount + cartShares[i]!) * 10000 > p.gross * universalLimitBp);
  if (overHardCombinedLine) {
    throw unprocessable(`Discounts on ${overHardCombinedLine.product.name} cannot exceed the universal maximum of ${universalLimitBp / 100}%`, 'UNIVERSAL_DISCOUNT_LIMIT');
  }
  if (totalDiscount > 0) {
    await authz.require('sales.discount', 'apply a discount');
    // Checkout rules: what a cashier may give alone; anything more needs a supervisor (sales.discount.override).
    const d = rules.discounts;
    const pct = (bp: number) => `${bp / 100}%`;
    if (!d.allowed) await authz.require('sales.discount.override', 'give a discount');
    const bigLine = priced.find((p) => p.gross > 0 && (p.discount * 10000) / p.gross > d.lineLimitBp);
    if (bigLine) await authz.require('sales.discount.override', `discount above ${pct(d.lineLimitBp)} on ${bigLine.product.name}`);
    if (linesGross > 0 && (totalDiscount * 10000) / linesGross > d.saleLimitBp) await authz.require('sales.discount.override', `discount above ${pct(d.saleLimitBp)} of the sale`);
    if (d.maxAmountCents > 0 && totalDiscount > d.maxAmountCents) await authz.require('sales.discount.override', `discount above ${(d.maxAmountCents / 100).toFixed(2)}`);
  }
  // ---- tax & totals ----
  const lines = priced.map((p, i) => {
    const amount = p.gross - p.discount - cartShares[i];
    const rate = p.product.taxRateBp ?? settings.defaultTaxRateBp ?? 0;
    const tax = calculateTax(amount, rate, settings.pricesIncludeTax ?? true);
    return { ...p, cartShare: cartShares[i], rate, tax };
  });
  const lineTotalCents = lines.reduce((a, l) => a + l.tax.gross, 0);
  const taxCents = lines.reduce((a, l) => a + l.tax.tax, 0);
  const netCents = lines.reduce((a, l) => a + l.tax.net, 0);
  // Round the payable to the nearest whole shilling when the rules say so; the difference is kept as rounding.
  const roundingCents = rules.pricing.roundToWholeShilling && lineTotalCents > 0 ? Math.round(lineTotalCents / 100) * 100 - lineTotalCents : 0;
  const totalCents = lineTotalCents + roundingCents;

  // ---- payments ----
  const paymentsSum = input.payments.reduce((a, p) => a + p.amountCents, 0);
  if (paymentsSum !== totalCents) {
    throw unprocessable(`Payments (${paymentsSum / 100}) must equal the sale total (${totalCents / 100})`, 'PAYMENT_MISMATCH', { totalCents, paymentsSum });
  }
  const saleId = new Types.ObjectId();
  const number = await nextDocumentNumber('sale', 'INV', new Date(), req.tenant?.settings?.timezone ?? 'Africa/Nairobi');
  const payments = [];
  let creditCents = 0;
  let changeCents = 0;
  let cashCents = 0;
  let loyaltyRedeemed = 0;
  // Used when the rules say the buyer is known by the number that paid with M-Pesa.
  let mpesaPayerPhone: string | null = null;
  for (const p of input.payments) {
    if (p.amountCents === 0) continue;
    if (!input.onlineOrderId && !paymentMethodAllowed(rules, p.method)) {
      const label = PAYMENT_METHOD_OPTIONS.find((o) => o.key === p.method)?.label ?? p.method;
      throw unprocessable(`${label} is not accepted at checkout (Settings → Checkout rules)`, 'PAYMENT_METHOD_OFF');
    }
    const row: Record<string, unknown> = { method: p.method, amountCents: p.amountCents, reference: p.reference };
    switch (p.method) {
      case 'cash': {
        const tendered = p.tenderedCents ?? p.amountCents;
        if (tendered < p.amountCents) throw badRequest('Cash tendered is less than the cash amount');
        row.tenderedCents = tendered;
        row.changeCents = tendered - p.amountCents;
        changeCents += tendered - p.amountCents;
        cashCents += p.amountCents;
        break;
      }
      case 'mpesa':
      case 'gateway': {
        // Only provider-confirmed intents can be used, each shilling once (atomic claim).
        const isMpesa = p.method === 'mpesa';
        if (!caps.modules.includes(isMpesa ? 'mpesa' : 'payments')) throw badRequest(isMpesa ? 'M-Pesa is not enabled' : 'Payment gateways are not enabled');
        if (!p.paymentIntentId) throw badRequest('Electronic payments must reference a confirmed payment');
        const intent = await PaymentIntent.findOneAndUpdate(
          // A branch server uses only payments that are its own (HQ hands out unassigned Paybill/Till payments by code).
          { _id: p.paymentIntentId, provider: isMpesa ? 'mpesa' : { $ne: 'mpesa' }, status: 'succeeded', ...(env().DEPLOYMENT_MODE === 'branch' ? { branchId: { $ne: null } } : {}), $expr: { $gte: [{ $subtract: ['$paidAmountCents', '$allocatedCents'] }, p.amountCents] } },
          { $inc: { allocatedCents: p.amountCents }, $set: { allocatedTo: { kind: 'sale', id: saleId, number }, allocatedAt: new Date() } },
          { new: true },
        );
        if (!intent) throw unprocessable('The payment is not confirmed, has already been used, or is less than the amount', isMpesa ? 'MPESA_NOT_AVAILABLE' : 'PAYMENT_NOT_AVAILABLE');
        row.reference = intent.receiptNumber ?? intent.reference;
        if (isMpesa && !mpesaPayerPhone) mpesaPayerPhone = normalizePhone(intent.phone ?? '') || null;
        row.paymentIntentId = intent._id;
        if (!isMpesa) row.provider = intent.provider;
        break;
      }
      case 'card': {
        if (p.paymentIntentId) throw badRequest('Only M-Pesa and gateway payments can reference a payment intent');
        if (!p.terminalTransactionId) break; // standalone card machine: recorded with the slip's approval code
        const x = await claimForSale({ txnId: p.terminalTransactionId, amountCents: p.amountCents, tillId: till._id, saleId, saleNumber: number });
        row.terminalTransactionId = x._id;
        row.provider = x.provider;
        row.sandbox = x.sandbox;
        row.reference = [x.sandbox ? 'SIMULATED – NOT A REAL PAYMENT' : null, x.cardScheme, x.last4 ? `****${x.last4}` : null, x.authCode ? `AUTH ${x.authCode}` : null, x.reference].filter(Boolean).join(' · ').slice(0, 100);
        break;
      }
      case 'credit': {
        if (!caps.modules.includes('customerCredit')) throw badRequest('Customer credit is not enabled');
        if (!customer || customer.kind === 'walk_in') throw unprocessable('Select a registered customer for credit sales', 'CUSTOMER_REQUIRED');
        await authz.require('sales.credit', 'sell on credit');
        if (customer.balanceCents + p.amountCents > customer.creditLimitCents) {
          await authz.require('credit.approve', `credit above ${customer.name}'s limit`);
        }
        creditCents += p.amountCents;
        break;
      }
      case 'loyalty': {
        if (!caps.modules.includes('loyalty') || !customer) throw badRequest('Loyalty redemption requires a customer and the loyalty module');
        const value = program.pointValueCents;
        if (p.amountCents % value !== 0) throw badRequest(`Loyalty redemptions must be multiples of ${value / 100}`);
        const points = p.amountCents / value;
        if (points + loyaltyRedeemed < program.minRedeemPoints) throw unprocessable(`At least ${program.minRedeemPoints} points must be used at a time`, 'POINTS_BELOW_MINIMUM');
        if ((loyaltyRedeemed + points) * value > Math.floor((totalCents * program.maxRedeemBp) / 10000)) throw unprocessable(`Points can pay at most ${program.maxRedeemBp / 100}% of a sale`, 'POINTS_ABOVE_LIMIT');
        const left = await changePoints({ customerId: customer._id, points: -points, kind: 'redeem', saleId, saleNumber: number, branchId: till.branchId, userId });
        if (left === null) throw unprocessable('Customer does not have enough loyalty points', 'INSUFFICIENT_POINTS');
        loyaltyRedeemed += points;
        break;
      }
      case 'voucher': {
        if (!p.reference) throw badRequest('Enter the voucher code');
        const v = await spendVoucher(p.reference, p.amountCents, { id: saleId, number });
        row.reference = v.code;
        break;
      }
      default:
        if (p.paymentIntentId) throw badRequest('Only M-Pesa and gateway payments can reference a payment intent');
        if (p.terminalTransactionId) throw badRequest('Only card payments can reference a card terminal payment');
    }
    payments.push(row);
  }

  // ---- stock ----
  const saleLines = [];
  for (const l of lines) {
    const mv = await applyMovement({
      product: l.product,
      productId: l.product._id,
      warehouseId: till.warehouseId,
      qty: -l.baseQty,
      type: 'sale',
      ref: { type: 'Sale', id: saleId, number },
      userId,
      serials: l.input.serials,
      batchNo: l.input.batchNo,
      allowNegative: settings.allowNegativeStock,
    });
    const warrantyEndsAt = l.product.warrantyMonths > 0 ? new Date(Date.now() + l.product.warrantyMonths * 30.4375 * 86400_000) : undefined;
    if (l.product.trackSerials && l.input.serials?.length) {
      await SerialItem.updateMany({ productId: l.product._id, serial: { $in: l.input.serials } }, { $set: { saleId, customerId: customer?._id, soldAt: new Date(), warrantyEndsAt } });
    }
    saleLines.push({
      productId: l.product._id,
      sku: l.product.sku,
      name: l.product.name,
      unitCode: l.unit.code,
      unitFactor: l.unit.factor,
      qty: l.lineQty,
      baseQty: l.baseQty,
      listPriceCents: l.quote.listPriceCents,
      unitPriceCents: l.unitPrice,
      discountCents: l.discount,
      cartDiscountCents: l.cartShare,
      taxRateBp: l.rate,
      taxCents: l.tax.tax,
      totalCents: l.tax.gross,
      netCents: l.tax.net,
      costCents: mv ? Math.round(mv.unitCostCents * l.baseQty) : 0,
      serials: l.input.serials?.length ? l.input.serials : undefined,
      batches: mv?.batches,
      promotionId: l.quote.promotionId,
      prescriptionRef: l.input.prescriptionRef,
      warrantyEndsAt,
    });
  }
  const promoIds = [...new Set(lines.map((l) => l.quote.promotionId).filter(Boolean).map(String))];
  if (promoIds.length) await Promotion.updateMany({ _id: { $in: promoIds } }, { $inc: { uses: 1 } });

  // ---- customer account, loyalty, commission ----
  let dueDate: Date | undefined;
  if (creditCents > 0 && customer) {
    const updated = await Customer.findOneAndUpdate({ _id: customer._id }, { $inc: { balanceCents: creditCents } }, { new: true });
    dueDate = new Date(Date.now() + (customer.paymentTermsDays ?? 30) * 86400_000);
    await LedgerEntry.create([{ partyType: 'customer', partyId: customer._id, kind: 'credit_sale', amountCents: creditCents, openCents: creditCents, balanceAfterCents: updated!.balanceCents, dueDate, ref: { type: 'Sale', id: saleId, number }, userId }]);
  }
  // Nobody typed a number, but M-Pesa knows who paid: that is the customer, so the points are theirs.
  if (!customer && mpesaPayerPhone && (phoneRule === 'mpesa' || phoneRule === 'both')) {
    customer = await customerByPhone(mpesaPayerPhone, rules.customer.createFromPhone, userId);
  }
  let loyaltyEarned = 0;
  if (customer && customer.kind !== 'walk_in' && caps.modules.includes('loyalty') && rules.customer.awardLoyalty) {
    // Higher CRM tiers earn faster (Loyalty program > tier multipliers); points paid with never earn points.
    const tier = Object.keys(program.tierMultipliersBp).length ? await customerTier(customer._id, settings.crm?.tiers) : null;
    loyaltyEarned = pointsEarned(program, totalCents - loyaltyRedeemed * program.pointValueCents, tier);
    if (loyaltyEarned > 0) await changePoints({ customerId: customer._id, points: loyaltyEarned, kind: 'earn', saleId, saleNumber: number, branchId: till.branchId, userId, note: tier ? `${tier} tier` : undefined });
  }
  let commissionCents = 0;
  const repId = input.salesRepId ?? customer?.salesRepId ?? undefined;
  if (repId && caps.modules.includes('salesReps')) {
    const rep = await User.findById(repId).lean();
    if (rep?.commissionRateBp) commissionCents = percentOf(netCents, rep.commissionRateBp);
  }

  if (customer) await Sale.updateOne({ _id: saleId }, { $set: { customerId: customer._id, ...(customer.name ? { customerName: customer.name } : {}) } });

  if (shift && cashCents > 0) {
    await CashMovement.create([{ shiftId: shift._id, tillId: till._id, type: 'sale', amountCents: cashCents, userId, ref: { type: 'Sale', id: saleId, number } }]);
  }

  if (input.salesDocumentId) {
    const doc = await SalesDocument.findOneAndUpdate(
      { _id: input.salesDocumentId, status: { $in: ['draft', 'sent', 'accepted'] } },
      { $set: { status: 'converted', convertedSaleId: saleId } },
      { new: true },
    );
    if (!doc) throw unprocessable('The quotation/order cannot be converted (already converted, cancelled or expired)', 'DOCUMENT_NOT_CONVERTIBLE');
    if (doc.stockReserved && doc.warehouseId) {
      for (const l of doc.lines) await adjustReserved(l.productId!, doc.warehouseId, -roundQty((l.qty ?? 0) * (l.unitFactor ?? 1)));
      await SalesDocument.updateOne({ _id: doc._id }, { $set: { stockReserved: false } });
    }
  }

  const [sale] = await Sale.create([
    {
      _id: saleId,
      number,
      clientRequestId: input.clientRequestId,
      branchId: till.branchId,
      warehouseId: till.warehouseId,
      tillId: till._id,
      shiftId: shift?._id,
      cashierId: userId,
      customerId: customer?._id,
      customerName: customer?.name ?? cashierOrder?.customerName ?? undefined,
      salesRepId: repId,
      priceList,
      lines: saleLines,
      grossCents: linesGross,
      discountCents: totalDiscount,
      taxCents,
      totalCents,
      roundingCents,
      netCents,
      costCents: saleLines.reduce((a, l) => a + l.costCents, 0),
      payments,
      paidCents: totalCents - creditCents,
      creditCents,
      changeCents,
      loyalty: { earned: loyaltyEarned, redeemed: loyaltyRedeemed },
      couponCode: input.couponCode,
      ageVerifiedBy,
      overrides: authz.overrides,
      salesDocumentId: input.salesDocumentId,
      dueDate,
      notes: input.notes,
      commissionCents,
      completedAt: new Date(),
    },
  ]);

  try {
    const selectedFiscalId = input.fiscalConfigId ?? input.etimsConfigId;
    const selectedFiscal = selectedFiscalId ? await IntegrationConfig.findById(selectedFiscalId) : null;
    if (selectedFiscalId && !selectedFiscal) {
      // A stale/missing selection never falls through to a different fiscal issuer; checkout stays complete.
    } else if (selectedFiscal && (selectedFiscal.kind === 'tims' || selectedFiscal.provider === 'etr')) {
      await queueSaleForTims(saleId, till.branchId, caps, { tillId: till._id, configId: selectedFiscal._id });
    } else {
      await queueSaleForEtims(saleId, till.branchId, caps, { tillId: till._id, configId: selectedFiscal?._id ?? input.etimsConfigId as any });
    }
  } catch (error) {
    // Fiscal queue/connector failures are logged for operators but never undo a paid, persisted sale.
    logger.error({ err: error, saleId: String(saleId) }, 'Could not enqueue fiscal receipt; checkout remains completed');
  }
  await audit(req, {
    action: 'sale.completed',
    entity: 'Sale',
    entityId: saleId,
    details: { number, totalCents, branch: branch?.code, overrides: authz.overrides.map((o) => o.action) },
    supervisorId: authz.overrides[0]?.supervisorId,
  });
  return sale;
}
