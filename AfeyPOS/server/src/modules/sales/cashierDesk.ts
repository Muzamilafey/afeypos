import { Router, type Request } from 'express';
import { z } from 'zod';
import { allocateProportionally, calculateTax, isPlainCashier, lineAmount, mergeCheckoutRules, PRICE_LISTS, roundQty } from '@afeypos/shared';
import { Customer, Product, SalesDocument, Till } from '../../models/index.js';
import { objectId, parse, positiveCents, qty } from '../../http/validate.js';
import { assertBranchAccess, requireModule, requirePermission } from '../../http/auth.js';
import { badRequest, notFound, unprocessable } from '../../lib/errors.js';
import { nextDocumentNumber } from '../../lib/numbering.js';
import { audit } from '../../lib/audit.js';
import { quotePrice } from '../catalog/pricing.js';
import { resolveUnit } from '../catalog/units.js';

const router = Router();

function assertDeskEnabled(req: Request) {
  const pricing = mergeCheckoutRules(req.tenant!.settings?.checkoutRules, req.tenant!.settings ?? {}).pricing;
  const wholesaleDesk = pricing.wholesaleAtTill && pricing.cashierDeskAtWholesale && req.capabilities!.priceLists.includes('wholesale');
  if (!pricing.cashierDeskAtTill && !wholesaleDesk) {
    throw unprocessable('The cashier desk is not enabled in Checkout rules', 'CASHIER_DESK_DISABLED');
  }
}

router.get('/cashier-orders', requireModule('pos'), requirePermission('sales.cashier'), async (req, res) => {
  assertDeskEnabled(req);
  const rules = mergeCheckoutRules(req.tenant!.settings?.checkoutRules, req.tenant!.settings ?? {});
  if (isPlainCashier(req.auth!.roles) && !rules.cashierPages.includes('cashierDesk')) {
    throw unprocessable('Cashier desk access is turned off for cashier users', 'CASHIER_DESK_ACCESS_DISABLED');
  }
  const orders = await SalesDocument.find({ type: 'sales_order', cashierDesk: true, status: 'sent' }).sort({ createdAt: 1 }).limit(200).lean();
  res.json({ data: orders });
});

const orderSchema = z.object({
  tillId: objectId,
  customerId: objectId.optional(),
  customerName: z.string().trim().min(1).max(160),
  priceList: z.enum(PRICE_LISTS),
  couponCode: z.string().trim().max(40).optional(),
  cartDiscountCents: positiveCents.default(0),
  lines: z.array(z.object({
    productId: objectId,
    unitCode: z.string().trim().max(20).optional(),
    qty,
    unitPriceCents: positiveCents.optional(),
    discountCents: positiveCents.default(0),
    serials: z.array(z.string().trim().min(1).max(80)).max(1000).optional(),
    prescriptionRef: z.string().trim().max(100).optional(),
  })).min(1).max(500),
});

router.post('/cashier-orders', requireModule('pos'), requirePermission('sales.create'), async (req, res) => {
  const body = parse(orderSchema, req.body);
  assertDeskEnabled(req);
  const settings = req.tenant!.settings ?? {};
  const rules = mergeCheckoutRules(settings.checkoutRules, settings);
  if (!rules.pricing.cashierDeskAtTill && body.priceList !== 'wholesale') throw unprocessable('Only wholesale orders can use the cashier desk with the current Checkout rules');
  if (!req.capabilities!.priceLists.includes(body.priceList)) throw unprocessable(`${body.priceList} pricing is not available for this business`);

  const till = await Till.findOne({ _id: body.tillId, active: true });
  if (!till) throw notFound('Till');
  assertBranchAccess(req, till.branchId);
  const customer = body.customerId ? await Customer.findOne({ _id: body.customerId, active: true }).lean() : null;
  if (body.customerId && !customer) throw notFound('Customer');

  const priced: { line: typeof body.lines[number]; product: any; unit: ReturnType<typeof resolveUnit>; unitPriceCents: number; grossCents: number; discountCents: number; taxRateBp: number }[] = [];
  for (const line of body.lines) {
    const product = await Product.findOne({ _id: line.productId, active: true });
    if (!product) throw notFound('Product');
    const unit = resolveUnit(product, line.unitCode);
    const lineQty = roundQty(line.qty);
    if (!Number.isInteger(lineQty) && !(product.allowFractional && req.capabilities!.checkout.allowFractionalQty)) {
      throw badRequest(`${product.name} cannot be sold in fractional quantities`);
    }
    if (product.minOrderQty > 0 && lineQty * unit.factor < product.minOrderQty) {
      throw unprocessable(`${product.name} has a minimum order of ${product.minOrderQty} ${product.baseUnit}`, 'MIN_ORDER_QTY');
    }
    if (product.requiresPrescription && req.capabilities!.modules.includes('prescriptions') && !line.prescriptionRef) {
      throw unprocessable(`${product.name} requires a prescription reference`, 'PRESCRIPTION_REQUIRED');
    }
    const quote = await quotePrice({ product, unitCode: unit.code, qty: lineQty, priceList: body.priceList, customerId: customer?._id, branchId: till.branchId, couponCode: body.couponCode, wholesaleByQty: rules.pricing.wholesaleByQuantity });
    const unitPriceCents = line.unitPriceCents ?? quote.unitPriceCents;
    const grossCents = lineAmount(lineQty, unitPriceCents);
    const discountCents = Math.min(line.discountCents, grossCents);
    if (grossCents > 0 && discountCents * 10000 > grossCents * rules.discounts.universalLimitBp) {
      throw unprocessable(`Discounts cannot exceed the universal maximum of ${rules.discounts.universalLimitBp / 100}%`, 'UNIVERSAL_DISCOUNT_LIMIT');
    }
    priced.push({ line: { ...line, qty: lineQty }, product, unit, unitPriceCents, grossCents, discountCents, taxRateBp: product.taxRateBp ?? settings.defaultTaxRateBp ?? 0 });
  }

  const grossCents = priced.reduce((sum, line) => sum + line.grossCents, 0);
  const itemDiscountCents = priced.reduce((sum, line) => sum + line.discountCents, 0);
  const cartDiscountCents = Math.min(body.cartDiscountCents, Math.max(0, grossCents - itemDiscountCents));
  const totalDiscountCents = itemDiscountCents + cartDiscountCents;
  if (grossCents > 0 && totalDiscountCents * 10000 > grossCents * rules.discounts.universalLimitBp) {
    throw unprocessable(`Discounts cannot exceed the universal maximum of ${rules.discounts.universalLimitBp / 100}%`, 'UNIVERSAL_DISCOUNT_LIMIT');
  }
  const cartShares = allocateProportionally(cartDiscountCents, priced.map((line) => line.grossCents - line.discountCents));
  const overHardCombinedLine = priced.find((line, i) => line.grossCents > 0 && (line.discountCents + cartShares[i]!) * 10000 > line.grossCents * rules.discounts.universalLimitBp);
  if (overHardCombinedLine) {
    throw unprocessable(`Discounts on ${overHardCombinedLine.product.name} cannot exceed the universal maximum of ${rules.discounts.universalLimitBp / 100}%`, 'UNIVERSAL_DISCOUNT_LIMIT');
  }
  const lines = priced.map((line, i) => {
    const tax = calculateTax(line.grossCents - line.discountCents - cartShares[i]!, line.taxRateBp, settings.pricesIncludeTax ?? true);
    return {
      productId: line.product._id, sku: line.product.sku, name: line.product.name, unitCode: line.unit.code, unitFactor: line.unit.factor,
      qty: line.line.qty, unitPriceCents: line.unitPriceCents, discountCents: line.discountCents, taxRateBp: line.taxRateBp,
      taxCents: tax.tax, totalCents: tax.gross, serials: line.line.serials, prescriptionRef: line.line.prescriptionRef,
      allowFractional: line.product.allowFractional, trackSerials: line.product.trackSerials, trackBatches: line.product.trackBatches,
      requiresPrescription: line.product.requiresPrescription, ageRestricted: line.product.ageRestricted, minAge: line.product.minAge,
    };
  });
  const totalCents = lines.reduce((sum, line) => sum + line.totalCents, 0);
  const roundingCents = rules.pricing.roundToWholeShilling && totalCents > 0 ? Math.round(totalCents / 100) * 100 - totalCents : 0;
  const number = await nextDocumentNumber('sales_order', 'SO', new Date(), req.tenant?.settings?.timezone ?? 'Africa/Nairobi');
  const order = await SalesDocument.create({
    type: 'sales_order', cashierDesk: true, number, customerId: customer?._id, customerName: customer?.name ?? body.customerName,
    branchId: till.branchId, warehouseId: till.warehouseId, priceList: body.priceList, couponCode: body.couponCode, lines,
    cartDiscountCents, roundingCents, totalCents: totalCents + roundingCents,
    taxCents: lines.reduce((sum, line) => sum + line.taxCents, 0), status: 'sent', createdBy: req.auth!.userId,
  });
  await audit(req, { action: 'cashier_order.created', entity: 'SalesDocument', entityId: order._id, details: { number, totalCents: order.totalCents, customerName: order.customerName } });
  res.status(201).json({ data: order, printWorkTicket: rules.pricing.cashierOrderMode === 'print' });
});

export const cashierDeskRoutes = router;
