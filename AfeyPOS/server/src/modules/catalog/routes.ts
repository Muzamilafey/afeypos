import { Router } from 'express';
import { z } from 'zod';
import { Types } from 'mongoose';
import { decodeScaleBarcode, detectBarcode, gtinAliases, mergeCheckoutRules, normalizeIsbn, PRICE_LISTS, PRODUCT_FIELDS } from '@afeypos/shared';
import { deleteProductsPermanently, scaleFormatsFor } from './barcodes.js';
import { Brand, Category, Counter, CustomerPrice, IntegrationConfig, Product, Promotion, RemoteStockRequest, StockLevel, UnitOfMeasure, Warehouse } from '../../models/index.js';
import { escapeRegex, idParam, objectId, pagination, parse, positiveCents } from '../../http/validate.js';
import { requireModule, requirePermission } from '../../http/auth.js';
import { withTransaction } from '../../db/connection.js';
import { AppError, badRequest, forbidden, notFound } from '../../lib/errors.js';
import { audit } from '../../lib/audit.js';
import { applyMovement } from '../inventory/stock.js';
import { requestRemoteStock } from '../inventory/remote.js';
import { ownsWarehouse } from '../sync/ownership.js';
import { quotePrice } from './pricing.js';
import { defaultSaleUnit } from './units.js';
import { productBarcodeFamily, relatedBarcodeProducts } from './barcodeFamily.js';
import { parseCsv, toCsv } from '../../lib/csv.js';
import { recordTombstone } from '../sync/hq.js';
import { queueItemRegistration } from '../etims/service.js';
import { EtrProgramTimsAdapter } from '../../integrations/tims/etrProgram.js';
import { env } from '../../config/env.js';

const router = Router();

const priceMap = z.object({ retail: positiveCents.nullish(), wholesale: positiveCents.nullish(), contractor: positiveCents.nullish() }).partial();

const unitSchema = z.object({
  code: z.string().trim().min(1).max(20),
  name: z.string().trim().min(1).max(40),
  factor: z.number().positive().max(1e6),
  prices: priceMap.default({}),
  isDefaultSale: z.boolean().optional(),
  isDefaultPurchase: z.boolean().optional(),
});

const productSchema = z.object({
  name: z.string().trim().min(1).max(200),
  sku: z.string().trim().min(1).max(64),
  type: z.enum(['stock', 'service', 'non_stock']).default('stock'),
  categoryId: objectId.nullish(),
  brandId: objectId.nullish(),
  description: z.string().max(2000).optional(),
  images: z.array(z.string().url().or(z.string().regex(/^\/api\/v1\/files\/[a-f0-9]{32}\.(png|jpg|webp)$/))).max(10).optional(),
  online: z.object({ enabled: z.boolean(), description: z.string().max(2000).optional(), featured: z.boolean().optional(), compareAtCents: z.number().int().min(0).nullable().optional(), badge: z.string().trim().max(20).optional() }).partial().optional(),
  baseUnit: z.string().trim().min(1).max(20).default('pc'),
  units: z.array(unitSchema).max(20).default([]),
  // Short in-house codes (e.g. "67") are valid barcodes too: imports accept them, so editing must as well.
  barcodes: z.array(z.object({ code: z.string().trim().min(1).max(64), unitCode: z.string().trim().min(1).max(20) })).max(50).default([]),
  costCents: positiveCents.default(0),
  prices: priceMap.default({}),
  priceTiers: z.array(z.object({ priceList: z.enum(PRICE_LISTS), minQty: z.number().positive(), priceCents: positiveCents })).max(20).default([]),
  minOrderQty: z.number().nonnegative().default(0),
  taxRateBp: z.number().int().min(0).max(10000).nullish(),
  trackStock: z.boolean().default(true),
  trackBatches: z.boolean().default(false),
  trackSerials: z.boolean().default(false),
  allowFractional: z.boolean().default(false),
  reorderLevel: z.number().nonnegative().default(0),
  reorderQty: z.number().nonnegative().default(0),
  attributes: z.record(z.string(), z.union([z.string().max(500), z.number(), z.boolean()])).default({}),
  warrantyMonths: z.number().int().min(0).max(240).default(0),
  requiresPrescription: z.boolean().default(false),
  ageRestricted: z.boolean().default(false),
  minAge: z.number().int().min(0).max(30).default(18),
  soldByWeight: z.boolean().default(false),
  sellingMethod: z.enum(['unit', 'weight', 'volume', 'length', 'area', 'pack', 'multi_uom', 'variants']).nullish(),
  minPriceCents: positiveCents.nullish(),
  branchPrices: z.array(z.object({ branchId: objectId, retail: positiveCents.nullish(), wholesale: positiveCents.nullish() })).max(200).default([]),
  maxStock: z.number().min(0).default(0),
  wholesaleMinQty: z.number().min(0).max(1e6).default(0),
  binLocation: z.string().trim().max(40).optional(),
  supplierId: objectId.nullish(),
  scaleIds: z.array(objectId).max(50).optional(),
  label: z.object({ copies: z.number().int().min(1).max(50), showPrice: z.boolean(), template: z.string().max(40) }).partial().optional(),
  plu: z.string().trim().regex(/^\d{1,6}$/).nullish(),
  parentId: objectId.nullish(),
  variantAttributes: z.record(z.string(), z.string().max(60)).optional(),
  active: z.boolean().default(true),
  etims: z.object({
    // Keep local/simulator codes flexible. Live VSCU payloads are separately checked against KRA's 10-digit format.
    itemClsCd: z.string().trim().regex(/^\d{1,32}$/, 'Item classification must contain 1 to 32 digits').optional().or(z.literal('')),
    digitaxItemClassCode: z.string().trim().regex(/^[1-9]\d{7}$/, 'DigiTax item class code must contain exactly 8 digits').optional().or(z.literal('')),
    taxTyCd: z.enum(['A', 'B', 'C', 'D', 'E']).optional().or(z.literal('')),
    itemTyCd: z.enum(['1', '2', '3']).optional(),
    originNationCd: z.string().trim().regex(/^[A-Z]{2}$/, 'Origin nation must be a two-letter country code').optional(),
    pkgUnitCd: z.string().trim().max(5).optional(),
    qtyUnitCd: z.string().trim().max(5).optional(),
    doNotSend: z.boolean().optional(),
  }).optional(),
  fiscal: z.object({ doNotSend: z.boolean().optional() }).optional(),
  tims: z.object({
    taxCode: z.enum(['A', 'B', 'C', 'D', 'E']).optional().or(z.literal('')),
    hsCode: z.string().trim().max(20).optional().or(z.literal('')),
    hsName: z.string().trim().max(20).optional().or(z.literal('')),
  }).optional(),
});

const createSchema = productSchema.extend({
  openingStock: z.array(z.object({ warehouseId: objectId, qty: z.number().positive(), unitCostCents: positiveCents.optional(), batchNo: z.string().optional(), expiryDate: z.coerce.date().optional(), serials: z.array(z.string()).optional() })).max(50).optional(),
});

type ProductInput = z.infer<typeof productSchema>;

/** Normalises units (base unit always present with factor 1) and checks barcode unit references. */
function normalizeProduct(p: ProductInput, caps: { productFields: readonly string[]; modules: readonly string[] }) {
  const units = p.units.filter((u) => u.code !== p.baseUnit);
  const base = p.units.find((u) => u.code === p.baseUnit);
  if (base && base.factor !== 1) throw badRequest('The base unit must have a conversion factor of 1');
  units.unshift({ code: p.baseUnit, name: base?.name ?? p.baseUnit, factor: 1, prices: base?.prices ?? {}, isDefaultSale: base?.isDefaultSale, isDefaultPurchase: base?.isDefaultPurchase });
  const codes = new Set(units.map((u) => u.code));
  if (codes.size !== units.length) throw badRequest('Unit codes must be unique');
  if (units.filter((u) => u.isDefaultSale).length > 1) throw badRequest('Choose one default sale unit per product');
  for (const b of p.barcodes) if (!codes.has(b.unitCode)) throw badRequest(`Barcode ${b.code} references unknown unit ${b.unitCode}`);
  if (new Set(p.barcodes.map((b) => b.code)).size !== p.barcodes.length) throw badRequest('Duplicate barcodes');
  if (p.trackSerials && p.allowFractional) throw badRequest('Serialised products cannot use fractional quantities');
  if (p.trackSerials && !caps.modules.includes('serialNumbers')) throw badRequest('Enable the serial numbers module first');
  if (p.trackBatches && !caps.modules.includes('batchExpiry')) throw badRequest('Enable the batches & expiry module first');
  const attributes = Object.fromEntries(Object.entries(p.attributes).filter(([k]) => (PRODUCT_FIELDS as readonly string[]).includes(k) || k.startsWith('custom_')));
  const trackStock = p.type === 'stock' ? p.trackStock : false;
  if (new Set(p.branchPrices.map((b) => String(b.branchId))).size !== p.branchPrices.length) throw badRequest('One price per branch');
  if (p.minPriceCents && p.prices.retail && p.minPriceCents > p.prices.retail) throw badRequest('The minimum price is higher than the retail price');
  return { ...p, barcodeFamily: productBarcodeFamily(p.name), units, attributes, trackStock };
}

/** Serialize barcode validation so concurrent product saves cannot claim the same code for unrelated items. */
async function lockBarcodeWrites() {
  await Counter.findOneAndUpdate({ key: '__catalog_barcode_integrity__' }, { $inc: { seq: 1 } }, { upsert: true, new: true });
}

/** Friendly duplicate checks (a PLU "0123" is the same scale item as "123"). */
async function assertUnique(p: { plu?: string | null; barcodes: { code: string }[]; sku: string; name: string; baseUnit: string }, selfId?: Types.ObjectId) {
  const not = selfId ? { _id: { $ne: selfId } } : {};
  if (p.plu) {
    const other = await Product.findOne({ ...not, plu: { $in: [...new Set([p.plu, String(Number(p.plu))])] } }, { name: 1 }).lean();
    if (other) throw new AppError(409, 'DUPLICATE_PLU', `PLU ${p.plu} is already used by ${other.name}`);
  }
  if (p.barcodes.length) {
    const codes = p.barcodes.map((b) => b.code);
    const others = await Product.find({ ...not, $or: [{ 'barcodes.code': { $in: codes } }, { 'barcodeAliases.code': { $in: codes } }] }, { name: 1, baseUnit: 1, barcodes: 1, barcodeAliases: 1 }).lean();
    for (const other of others) {
      const alias = other.barcodeAliases?.find((b) => codes.includes(b.code));
      const existing = other.barcodes.find((b) => codes.includes(b.code));
      if (!alias && existing && relatedBarcodeProducts(p, other)) continue;
      const existingCode = alias?.code ?? existing?.code;
      throw new AppError(409, 'DUPLICATE_BARCODE', `Barcode ${existingCode} is already on ${other.name}; shared barcodes require the same first name and base unit`);
    }
  }
}


// ---- categories, brands and units ----
/** Products per category / brand, for the lists (and to refuse deleting what is in use). */
async function countBy(field: 'categoryId' | 'brandId') {
  const rows = await Product.aggregate([{ $match: { [field]: { $ne: null } } }, { $group: { _id: `$${field}`, n: { $sum: 1 } } }]);
  return new Map(rows.map((r) => [String(r._id), r.n as number]));
}

router.get('/categories', requirePermission('products.read'), async (req, res) => {
  const rows = await Category.find({}).sort({ sortOrder: 1, name: 1 }).lean();
  if (req.query.withCounts !== 'true') return void res.json({ data: rows });
  const n = await countBy('categoryId');
  res.json({ data: rows.map((c) => ({ ...c, productCount: n.get(String(c._id)) ?? 0 })) });
});
router.post('/categories', requirePermission('products.manage'), async (req, res) => {
  const body = parse(z.object({ name: z.string().trim().min(1).max(80), parentId: objectId.nullish(), color: z.string().max(20).optional(), sortOrder: z.number().int().default(0) }), req.body);
  if (await Category.exists({ name: body.name })) throw new AppError(409, 'DUPLICATE', `A category called "${body.name}" already exists`);
  res.status(201).json({ data: await Category.create(body) });
});
router.patch('/categories/:id', requirePermission('products.manage'), async (req, res) => {
  const body = parse(z.object({ name: z.string().trim().min(1).max(80), parentId: objectId.nullish(), color: z.string().max(20), sortOrder: z.number().int(), active: z.boolean() }).partial(), req.body);
  if (body.parentId && String(body.parentId) === String(req.params.id)) throw badRequest('A category cannot be inside itself');
  const c = await Category.findOneAndUpdate({ _id: idParam(req.params.id) }, { $set: body }, { new: true });
  if (!c) throw notFound('Category');
  res.json({ data: c });
});
router.delete('/categories/:id', requirePermission('products.manage'), async (req, res) => {
  const id = idParam(req.params.id);
  const used = await Product.countDocuments({ categoryId: id });
  if (used) throw new AppError(409, 'IN_USE', `${used} product(s) are in this category: move them first, or hide the category instead`);
  if (await Category.exists({ parentId: id })) throw new AppError(409, 'IN_USE', 'Other categories are inside this one');
  const c = await Category.findOneAndDelete({ _id: id });
  if (!c) throw notFound('Category');
  await recordTombstone(Category.collection.collectionName, id);
  await audit(req, { action: 'category.deleted', entity: 'Category', entityId: id, details: { name: c.name } });
  res.json({ ok: true });
});

router.get('/brands', requirePermission('products.read'), async (req, res) => {
  const rows = await Brand.find({}).sort({ name: 1 }).lean();
  if (req.query.withCounts !== 'true') return void res.json({ data: rows });
  const n = await countBy('brandId');
  res.json({ data: rows.map((b) => ({ ...b, productCount: n.get(String(b._id)) ?? 0 })) });
});
router.post('/brands', requirePermission('products.manage'), async (req, res) => {
  const body = parse(z.object({ name: z.string().trim().min(1).max(80) }), req.body);
  if (await Brand.exists({ name: body.name })) throw new AppError(409, 'DUPLICATE', `A brand called "${body.name}" already exists`);
  res.status(201).json({ data: await Brand.create(body) });
});
router.patch('/brands/:id', requirePermission('products.manage'), async (req, res) => {
  const body = parse(z.object({ name: z.string().trim().min(1).max(80) }), req.body);
  const b = await Brand.findOneAndUpdate({ _id: idParam(req.params.id) }, { $set: body }, { new: true });
  if (!b) throw notFound('Brand');
  res.json({ data: b });
});
router.delete('/brands/:id', requirePermission('products.manage'), async (req, res) => {
  const id = idParam(req.params.id);
  const used = await Product.countDocuments({ brandId: id });
  if (used) throw new AppError(409, 'IN_USE', `${used} product(s) have this brand: change them first`);
  const b = await Brand.findOneAndDelete({ _id: id });
  if (!b) throw notFound('Brand');
  await recordTombstone(Brand.collection.collectionName, id);
  await audit(req, { action: 'brand.deleted', entity: 'Brand', entityId: id, details: { name: b.name } });
  res.json({ ok: true });
});

const DEFAULT_UNITS = [
  { code: 'pc', name: 'Piece', allowFractional: false }, { code: 'kg', name: 'Kilogram', allowFractional: true }, { code: 'g', name: 'Gram', allowFractional: true },
  { code: 'l', name: 'Litre', allowFractional: true }, { code: 'ml', name: 'Millilitre', allowFractional: true }, { code: 'pkt', name: 'Packet', allowFractional: false },
  { code: 'ctn', name: 'Carton', allowFractional: false }, { code: 'dz', name: 'Dozen', allowFractional: false }, { code: 'bale', name: 'Bale', allowFractional: false },
  { code: 'crate', name: 'Crate', allowFractional: false }, { code: 'm', name: 'Metre', allowFractional: true }, { code: 'bag', name: 'Bag', allowFractional: false },
];

/** Units of measure, with how many products use each as their base or extra unit. Common units are added once. */
router.get('/units', requirePermission('products.read'), async (_req, res) => {
  // Branch servers get the units from head office (seeding them here too would clash with HQ's copies).
  if (env().DEPLOYMENT_MODE !== 'branch' && !(await UnitOfMeasure.exists({}))) await UnitOfMeasure.insertMany(DEFAULT_UNITS, { ordered: false }).catch(() => undefined);
  const [units, base, extra] = await Promise.all([
    UnitOfMeasure.find({}).sort({ code: 1 }).lean(),
    Product.aggregate([{ $group: { _id: '$baseUnit', n: { $sum: 1 } } }]),
    Product.aggregate([{ $unwind: '$units' }, { $group: { _id: '$units.code', n: { $sum: 1 } } }]),
  ]);
  const usage = new Map<string, number>();
  for (const r of [...base, ...extra]) usage.set(String(r._id).toLowerCase(), (usage.get(String(r._id).toLowerCase()) ?? 0) + r.n);
  const known = new Set(units.map((u) => u.code));
  // Units products already use but that are not in the list yet.
  const unlisted = [...usage.keys()].filter((c) => !known.has(c)).map((code) => ({ _id: null, code, name: code, allowFractional: false, active: true, unlisted: true }));
  res.json({ data: [...units, ...unlisted].map((u) => ({ ...u, productCount: usage.get(u.code) ?? 0 })) });
});
const unitBody = z.object({ code: z.string().trim().toLowerCase().regex(/^[a-z0-9._-]{1,12}$/, 'Short code: letters and digits, e.g. kg, ctn24'), name: z.string().trim().min(1).max(40), allowFractional: z.boolean().default(false), active: z.boolean().default(true) });
router.post('/units', requirePermission('products.manage'), async (req, res) => {
  const body = parse(unitBody, req.body);
  if (await UnitOfMeasure.exists({ code: body.code })) throw new AppError(409, 'DUPLICATE', `Unit "${body.code}" already exists`);
  res.status(201).json({ data: await UnitOfMeasure.create(body) });
});
router.patch('/units/:id', requirePermission('products.manage'), async (req, res) => {
  const body = parse(unitBody.omit({ code: true }).partial(), req.body);
  const u = await UnitOfMeasure.findOneAndUpdate({ _id: idParam(req.params.id) }, { $set: body }, { new: true });
  if (!u) throw notFound('Unit');
  res.json({ data: u });
});
router.delete('/units/:id', requirePermission('products.manage'), async (req, res) => {
  const u = await UnitOfMeasure.findById(idParam(req.params.id));
  if (!u) throw notFound('Unit');
  const used = await Product.countDocuments({ $or: [{ baseUnit: u.code }, { 'units.code': u.code }] });
  if (used) throw new AppError(409, 'IN_USE', `${used} product(s) use "${u.code}": hide it instead`);
  await u.deleteOne();
  await recordTombstone(UnitOfMeasure.collection.collectionName, u._id);
  res.json({ ok: true });
});

/**
 * Barcode check: which symbology (EAN-13/8, UPC-A/E, GTIN-14, Code 39/128) and is its check digit right, is it a scale barcode, and which
 * product (and unit) it belongs to. Used by Barcode verify before printing labels or receiving stock.
 */
router.get('/barcodes/verify', requirePermission('products.read'), async (req, res) => {
  const { code } = parse(z.object({ code: z.string().trim().min(1).max(64) }), req.query);
  const info = detectBarcode(code);
  const isbn = info.isbn ?? normalizeIsbn(code);
  const scale = decodeScaleBarcode(code, scaleFormatsFor(req));
  const aliases = gtinAliases(code);
  const matches = await Product.find({ $or: [{ 'barcodes.code': { $in: [code, ...aliases] } }, { 'barcodeAliases.code': code }, { sku: code }, { plu: code }, ...(isbn && isbn !== code ? [{ 'barcodes.code': isbn }] : [])] }, { name: 1, sku: 1, barcodes: 1, barcodeAliases: 1, baseUnit: 1, prices: 1, active: 1 }).limit(5).lean();
  const barcodeProducts = matches.filter((p) => p.barcodes?.some((b) => b.code === code || aliases.includes(b.code)) || p.barcodeAliases?.some((b) => b.code === code));
  const shared = barcodeProducts.length > 1 && barcodeProducts.every((p) => relatedBarcodeProducts(barcodeProducts[0]!, p));
  const scaleProduct = !matches.length && scale ? await Product.findOne({ plu: { $in: [scale.itemCode, String(Number(scale.itemCode))] } }, { name: 1, sku: 1, baseUnit: 1, prices: 1, active: 1 }).lean() : null;
  res.json({ data: {
    code, format: info.format, checkDigitValid: info.checkDigitValid, restricted: info.restricted, warnings: info.warnings, gtin13: info.gtin13,
    isbn: isbn && isbn !== code ? isbn : null, scale: scale ? { ...scale, product: scaleProduct } : null,
    products: matches.map((p) => ({ ...p, unitCode: p.barcodes?.find((b) => b.code === code || aliases.includes(b.code))?.unitCode ?? p.barcodeAliases?.find((b) => b.code === code)?.unitCode ?? p.baseUnit })),
    duplicate: barcodeProducts.length > 1 && !shared,
    shared,
  } });
});

// ---- products ----
router.get('/products', requirePermission('products.read'), async (req, res) => {
  const q = parse(pagination.extend({ categoryId: objectId.optional(), active: z.enum(['true', 'false']).optional(), type: z.string().optional(), lowStock: z.enum(['true']).optional(), warehouseId: objectId.optional(), online: z.enum(['true']).optional() }), req.query);
  const filter: Record<string, unknown> = {};
  if (q.online) filter['online.enabled'] = true;
  if (q.categoryId) filter.categoryId = q.categoryId;
  if (q.active) filter.active = q.active === 'true';
  if (q.type) filter.type = q.type;
  if (q.q) {
    const rx = new RegExp(escapeRegex(q.q), 'i');
    const isbn = normalizeIsbn(q.q);
    filter.$or = [{ name: rx }, { sku: rx }, { 'barcodes.code': q.q }, { 'barcodeAliases.code': q.q }, { plu: q.q }, { 'attributes.department': rx }, ...(isbn ? [{ 'barcodes.code': isbn }] : [])];
  }
  const [rows, total] = await Promise.all([
    Product.find(filter).sort({ name: 1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    Product.countDocuments(filter),
  ]);
  const levels = await StockLevel.find({ productId: { $in: rows.map((r) => r._id) }, ...(q.warehouseId ? { warehouseId: q.warehouseId } : {}) }).lean();
  const byProduct = new Map<string, { qty: number; reserved: number }>();
  for (const l of levels) {
    const cur = byProduct.get(String(l.productId)) ?? { qty: 0, reserved: 0 };
    cur.qty += l.qty;
    cur.reserved += l.reserved ?? 0;
    byProduct.set(String(l.productId), cur);
  }
  const data = rows.map((r) => ({ ...r, stock: byProduct.get(String(r._id)) ?? { qty: 0, reserved: 0 } }));
  res.json({ data: q.lowStock ? data.filter((d) => d.trackStock && d.stock.qty <= d.reorderLevel) : data, total, page: q.page, limit: q.limit });
});

/**
 * Checkout lookup: exact barcode (including variable-weight scale barcodes), PLU or SKU.
 * Returns the product, the matched unit and, for scale barcodes, the embedded quantity/price.
 */
router.get('/products/lookup', requirePermission('products.read'), async (req, res) => {
  const { code, warehouseId } = parse(z.object({ code: z.string().trim().min(1).max(64), warehouseId: objectId.optional() }), req.query);
  const directMatches = await Product.find({ 'barcodes.code': code, active: true }).sort({ name: 1 }).limit(50).lean();
  let product: (typeof directMatches)[number] | null = directMatches[0] ?? null;
  if (directMatches.length > 1) {
    const productIds = directMatches.map((p) => p._id);
    const levels = await StockLevel.find({ productId: { $in: productIds }, ...(warehouseId ? { warehouseId } : {}) }).lean();
    const perProduct = new Map<string, { qty: number; reserved: number }>();
    for (const level of levels) {
      const key = String(level.productId);
      const current = perProduct.get(key) ?? { qty: 0, reserved: 0 };
      current.qty += level.qty;
      current.reserved += level.reserved ?? 0;
      perProduct.set(key, current);
    }
    const combinedStock = [...perProduct.values()].reduce((sum, stock) => ({ qty: sum.qty + stock.qty, reserved: sum.reserved + stock.reserved }), { qty: 0, reserved: 0 });
    return void res.json({ data: {
      choices: directMatches.map((matched) => ({
        product: matched,
        unitCode: matched.barcodes.find((b) => b.code === code)?.unitCode ?? matched.baseUnit,
        stock: perProduct.get(String(matched._id)) ?? { qty: 0, reserved: 0 },
      })),
      combinedStock: { ...combinedStock, available: Math.max(0, combinedStock.qty - combinedStock.reserved), baseUnit: directMatches[0]!.baseUnit },
    } });
  }
  let unitCode = product?.barcodes.find((b) => b.code === code)?.unitCode;
  if (!product) {
    // The same GTIN as another scanner sends it (UPC-A with/without the leading 0, UPC-E).
    const aliases = gtinAliases(code);
    if (aliases.length) {
      product = await Product.findOne({ 'barcodes.code': { $in: aliases }, active: true }).lean();
      unitCode = product?.barcodes.find((b) => aliases.includes(b.code))?.unitCode;
    }
  }
  if (!product) {
    product = await Product.findOne({ 'barcodeAliases.code': code, active: true }).lean();
    unitCode = product?.barcodeAliases.find((b) => b.code === code)?.unitCode;
  }
  let weighed: { qty?: number; priceCents?: number; format?: string } | undefined;
  if (!product) {
    const parsed = decodeScaleBarcode(code, scaleFormatsFor(req));
    if (parsed) {
      product = await Product.findOne({ plu: String(Number(parsed.itemCode)), active: true }).lean() ?? await Product.findOne({ plu: parsed.itemCode, active: true }).lean();
      if (product) {
        unitCode = product.baseUnit;
        weighed = parsed.weight !== undefined ? { qty: parsed.weight, format: parsed.formatName } : { priceCents: parsed.priceCents, format: parsed.formatName };
      }
    }
  }
  if (!product) {
    // ISBN typed with hyphens or as ISBN-10 (older books print ISBN-10 only).
    const isbn = normalizeIsbn(code);
    if (isbn && isbn !== code) {
      product = await Product.findOne({ 'barcodes.code': isbn, active: true }).lean();
      unitCode = product?.barcodes.find((b) => b.code === isbn)?.unitCode;
    }
  }
  if (!product) product = await Product.findOne({ $or: [{ sku: code }, { plu: code }], active: true }).lean();
  if (!product) throw notFound('Product');
  const stock = warehouseId ? await StockLevel.findOne({ productId: product._id, warehouseId }).lean() : null;
  res.json({ data: { product, unitCode: unitCode ?? defaultSaleUnit(product), weighed, stock: stock ? { qty: stock.qty, reserved: stock.reserved } : null } });
});

/** A compact Code 128 print alias resolves to the same product/unit while preserving its original barcode. */
router.post('/products/:id/print-barcode-alias', requirePermission('products.manage'), async (req, res) => {
  const id = idParam(req.params.id);
  const body = parse(z.object({ unitCode: z.string().trim().min(1).max(20), sourceCode: z.string().trim().min(1).max(64) }), req.body);
  const product = await Product.findById(id);
  if (!product) throw notFound('Product');
  const validSource = product.barcodes.some((b) => b.code === body.sourceCode && b.unitCode === body.unitCode)
    || (product.sku === body.sourceCode && body.unitCode === product.baseUnit);
  if (!validSource) throw badRequest('The original barcode or SKU does not belong to this product unit');
  const existing = product.barcodeAliases.find((b) => b.sourceCode === body.sourceCode && b.unitCode === body.unitCode);
  if (existing) return void res.json({ data: { code: existing.code, sourceCode: existing.sourceCode, unitCode: existing.unitCode, existing: true } });

  // Four Code 128 characters fit in 25.2 mm. Start with a letter so the alias cannot be read as a numeric PLU.
  let alias: { code: string; sourceCode: string; unitCode: string } | undefined;
  for (let guard = 0; guard < 1_213_056; guard++) {
    const counter = await Counter.findOneAndUpdate({ key: 'print-barcode-alias' }, { $inc: { seq: 1 } }, { upsert: true, new: true });
    if (counter!.seq > 26 * 36 ** 3) throw new AppError(422, 'SHORT_BARCODE_LIMIT', 'No more short print barcodes are available for this business');
    const sequence = counter!.seq - 1;
    const code = `${String.fromCharCode(65 + Math.floor(sequence / (36 ** 3)))}${(sequence % (36 ** 3)).toString(36).toUpperCase().padStart(3, '0')}`;
    const used = await Product.exists({ $or: [{ 'barcodes.code': code }, { 'barcodeAliases.code': code }, { sku: code }, { plu: code }] });
    if (!used) { alias = { code, sourceCode: body.sourceCode, unitCode: body.unitCode }; break; }
  }
  if (!alias) throw new AppError(422, 'SHORT_BARCODE_LIMIT', 'Could not find an unused short print barcode');

  const write = await Product.updateOne(
    { _id: id, barcodeAliases: { $not: { $elemMatch: { sourceCode: body.sourceCode, unitCode: body.unitCode } } } },
    { $push: { barcodeAliases: alias } },
  );
  if (!write.modifiedCount) {
    const current = (await Product.findById(id, { barcodeAliases: 1 }).lean())?.barcodeAliases?.find((b) => b.sourceCode === body.sourceCode && b.unitCode === body.unitCode);
    if (current) return void res.json({ data: { code: current.code, sourceCode: current.sourceCode, unitCode: current.unitCode, existing: true } });
    throw notFound('Product');
  }
  await audit(req, { action: 'product.print_barcode_alias_created', entity: 'Product', entityId: id, details: { sourceCode: body.sourceCode, code: alias.code, unitCode: body.unitCode } });
  res.status(201).json({ data: { ...alias, existing: false } });
});

router.get('/products/:id', requirePermission('products.read'), async (req, res) => {
  const p = await Product.findById(idParam(req.params.id)).lean();
  if (!p) throw notFound('Product');
  const levels = await StockLevel.find({ productId: p._id }).lean();
  const variants = await Product.find({ parentId: p._id }, { name: 1, sku: 1, variantAttributes: 1 }).lean();
  const pendingStock = await RemoteStockRequest.find({ productId: p._id, status: { $in: ['pending', 'failed'] } }, { warehouseId: 1, qty: 1, status: 1, error: 1, createdAt: 1 }).lean();
  res.json({ data: { ...p, levels, variants, pendingStock } });
});

/** Updates selected product prices without requiring the rest of the product form. */
router.patch('/products/:id/prices', requirePermission('products.read'), async (req, res) => {
  const id = idParam(req.params.id);
  const body = parse(z.object({
    costCents: positiveCents.optional(),
    prices: z.object({ retail: positiveCents.nullish().optional(), wholesale: positiveCents.nullish().optional() }).partial().optional(),
  }).refine((b) => b.costCents !== undefined || Object.keys(b.prices ?? {}).length > 0, 'Change at least one price'), req.body);
  if (body.costCents !== undefined && !req.auth!.permissions.has('products.cost')) throw forbidden('Missing permission: products.cost');
  if (body.prices && Object.keys(body.prices).length && !req.auth!.permissions.has('prices.manage')) throw forbidden('Missing permission: prices.manage');
  const before = await Product.findById(id).lean();
  if (!before) throw notFound('Product');
  const set: Record<string, number> = {};
  const unset: Record<string, 1> = {};
  if (body.costCents !== undefined) set.costCents = body.costCents;
  for (const key of ['retail', 'wholesale'] as const) {
    const value = body.prices?.[key];
    if (value === undefined) continue;
    if (value === null) unset[`prices.${key}`] = 1;
    else set[`prices.${key}`] = value;
  }
  const update: Record<string, unknown> = {};
  if (Object.keys(set).length) update.$set = set;
  if (Object.keys(unset).length) update.$unset = unset;
  const product = await Product.findOneAndUpdate({ _id: id }, update, { new: true, runValidators: true }).lean();
  if (!product) throw notFound('Product');
  await audit(req, { action: 'product.prices_updated', entity: 'Product', entityId: id, details: {
    costBefore: before.costCents, costAfter: product.costCents,
    pricesBefore: before.prices, pricesAfter: product.prices,
  } });
  res.json({ data: product });
});

router.post('/products/:id/quote', requirePermission('products.read'), async (req, res) => {
  const body = parse(z.object({ unitCode: z.string().optional(), qty: z.number().positive(), priceList: z.enum(PRICE_LISTS).default('retail'), customerId: objectId.optional(), branchId: objectId.optional(), couponCode: z.string().optional() }), req.body);
  const product = await Product.findById(idParam(req.params.id));
  if (!product) throw notFound('Product');
  const rules = mergeCheckoutRules(req.tenant!.settings?.checkoutRules, req.tenant!.settings ?? {});
  res.json({ data: await quotePrice({ product, ...body, wholesaleByQty: rules.pricing.wholesaleByQuantity }) });
});

router.post('/products', requirePermission('products.manage'), async (req, res) => {
  const input = parse(createSchema, req.body);
  const { openingStock, ...rest } = input;
  const data = normalizeProduct(rest, req.capabilities!);
  const product = await withTransaction(async () => {
    await lockBarcodeWrites();
    await assertUnique(data);
    const [p] = await Product.create([data]);
    for (const os of openingStock ?? []) {
      if (!(await Warehouse.exists({ _id: os.warehouseId }))) throw notFound('Warehouse');
      // A branch with its own server owns its stock: head office sends the opening stock there instead.
      if (env().DEPLOYMENT_MODE === 'hq' && !(await ownsWarehouse(os.warehouseId))) {
        await requestRemoteStock({ productId: p._id, warehouseId: os.warehouseId, qty: os.qty, unitCostCents: os.unitCostCents ?? p.costCents, batchNo: os.batchNo, expiryDate: os.expiryDate, serials: os.serials, userId: req.auth!.userId });
        continue;
      }
      await applyMovement({ product: p, productId: p._id, warehouseId: os.warehouseId, qty: os.qty, type: 'opening', unitCostCents: os.unitCostCents ?? p.costCents, reason: 'Opening stock', ref: { type: 'Product', id: p._id, number: p.sku }, userId: req.auth!.userId, batchNo: os.batchNo, expiryDate: os.expiryDate, serials: os.serials });
    }
    await audit(req, { action: 'product.created', entity: 'Product', entityId: p._id, details: { sku: p.sku } });
    return p;
  });
  await queueItemRegistration(product._id, req.capabilities!);
  const pendingStock = await RemoteStockRequest.countDocuments({ productId: product._id, status: 'pending' });
  res.status(201).json({ data: product, pendingStock });
});

router.put('/products/:id', requirePermission('products.manage'), async (req, res) => {
  const id = idParam(req.params.id);
  const input = parse(productSchema, req.body);
  const before = await Product.findById(id).lean();
  if (!before) throw notFound('Product');
  const priceShape = (x: { prices?: unknown; minPriceCents?: number | null; wholesaleMinQty?: number | null; branchPrices?: { branchId: unknown; retail?: number | null; wholesale?: number | null }[]; units?: { code: string; prices?: unknown }[] }) => JSON.stringify([x.prices, x.minPriceCents ?? null, x.wholesaleMinQty ?? 0, (x.branchPrices ?? []).map((b) => [String(b.branchId), b.retail ?? null, b.wholesale ?? null]), (x.units ?? []).map((u) => [u.code, u.prices ?? {}])]);
  if (priceShape(before) !== priceShape(input) && !req.auth!.permissions.has('prices.manage')) throw badRequest('You need the prices.manage permission to change prices');
  const data = normalizeProduct(input, req.capabilities!);
  // Staff who cannot see cost prices cannot change them either (their editor does not show the cost).
  if (!req.auth!.permissions.has('products.cost')) data.costCents = before.costCents ?? 0;
  if (before.trackSerials !== data.trackSerials || before.trackBatches !== data.trackBatches) {
    const hasStock = await StockLevel.exists({ productId: id, qty: { $ne: 0 } });
    if (hasStock) throw badRequest('Batch/serial tracking can only be changed when the product has no stock');
  }
  // eTIMS settings are merged field by field so the registered item code is kept.
  const { etims, ...rest } = data;
  const etimsSet = Object.fromEntries(Object.entries(etims ?? {}).map(([k, v]) => [`etims.${k}`, v || undefined]));
  const update: Record<string, unknown> = { $set: { ...rest, ...etimsSet } };
  if ((before.etims?.itemClsCd ?? '') !== (data.etims?.itemClsCd ?? '') || (before.etims?.digitaxItemClassCode ?? '') !== (data.etims?.digitaxItemClassCode ?? '')) update.$unset = { 'etims.registeredAt': 1, 'etims.error': 1 };
  const p = await withTransaction(async () => {
    await lockBarcodeWrites();
    await assertUnique(data, id);
    return Product.findOneAndUpdate({ _id: id }, update, { new: true, runValidators: true });
  });
  if (p) await queueItemRegistration(p._id, req.capabilities!);
  await audit(req, { action: 'product.updated', entity: 'Product', entityId: id, details: { pricesBefore: before.prices, pricesAfter: data.prices, costBefore: before.costCents, costAfter: data.costCents } });
  res.json({ data: p });
});

router.delete('/products/:id', requirePermission('products.manage'), async (req, res) => {
  const id = idParam(req.params.id);
  const p = await Product.findById(id).lean();
  if (!p) throw notFound('Product');
  const deleted = await deleteProductsPermanently([id]);
  if (!deleted.has(String(id))) throw notFound('Product');
  await audit(req, { action: 'product.deleted', entity: 'Product', entityId: p._id, details: { sku: p.sku } });
  res.json({ data: { _id: p._id, name: p.name, sku: p.sku, deleted: true } });
});

// ---- customer-specific pricing ----
router.get('/customer-prices', requirePermission('products.read'), requireModule('customerPricing'), async (req, res) => {
  const { customerId, productId } = parse(z.object({ customerId: objectId.optional(), productId: objectId.optional() }), req.query);
  res.json({ data: await CustomerPrice.find({ ...(customerId ? { customerId } : {}), ...(productId ? { productId } : {}) }).lean() });
});
router.put('/customer-prices', requirePermission('prices.manage'), requireModule('customerPricing'), async (req, res) => {
  const body = parse(z.object({ customerId: objectId, productId: objectId, unitCode: z.string(), priceCents: positiveCents }), req.body);
  const r = await CustomerPrice.findOneAndUpdate({ customerId: body.customerId, productId: body.productId, unitCode: body.unitCode }, { $set: { priceCents: body.priceCents } }, { upsert: true, new: true });
  await audit(req, { action: 'price.customer_set', entity: 'CustomerPrice', entityId: r!._id, details: body });
  res.json({ data: r });
});
router.delete('/customer-prices/:id', requirePermission('prices.manage'), requireModule('customerPricing'), async (req, res) => {
  const id = idParam(req.params.id);
  await CustomerPrice.deleteOne({ _id: id });
  await recordTombstone(CustomerPrice.collection.collectionName, id);
  res.json({ ok: true });
});

// ---- promotions ----
const promoSchema = z.object({
  name: z.string().trim().min(1).max(120),
  kind: z.enum(['percent', 'fixed_price']),
  value: z.number().int().positive(),
  productIds: z.array(objectId).default([]),
  categoryIds: z.array(objectId).default([]),
  branchIds: z.array(objectId).default([]),
  couponCode: z.string().trim().toUpperCase().max(40).nullish(),
  minQty: z.number().nonnegative().default(0),
  startsAt: z.coerce.date().nullish(),
  endsAt: z.coerce.date().nullish(),
  active: z.boolean().default(true),
  maxUses: z.number().int().positive().nullish(),
});
router.get('/promotions', requirePermission('products.read'), requireModule('promotions'), async (_req, res) => {
  res.json({ data: await Promotion.find({}).sort({ createdAt: -1 }).lean() });
});
router.post('/promotions', requirePermission('prices.manage'), requireModule('promotions'), async (req, res) => {
  const body = parse(promoSchema, req.body);
  if (body.kind === 'percent' && body.value > 10000) throw badRequest('Percent promotions are in basis points (max 10000)');
  const p = await Promotion.create(body);
  await audit(req, { action: 'promotion.created', entity: 'Promotion', entityId: p._id });
  res.status(201).json({ data: p });
});
router.patch('/promotions/:id', requirePermission('prices.manage'), requireModule('promotions'), async (req, res) => {
  const body = parse(promoSchema.partial(), req.body);
  const p = await Promotion.findOneAndUpdate({ _id: idParam(req.params.id) }, { $set: body }, { new: true });
  if (!p) throw notFound('Promotion');
  res.json({ data: p });
});

// ---- CSV import / export ----
router.get('/products-export.csv', requirePermission('products.read'), async (req, res) => {
  const showCost = req.auth!.permissions.has('products.cost');
  const products = await Product.find({}).sort({ sku: 1 }).lean();
  const cats = new Map((await Category.find({}).lean()).map((c) => [String(c._id), c.name]));
  const rows = products.map((p) => ({
    sku: p.sku, name: p.name, type: p.type, category: p.categoryId ? cats.get(String(p.categoryId)) ?? '' : '', baseUnit: p.baseUnit,
    unitConversions: p.units.filter((u) => u.code !== p.baseUnit).map((u) => `${u.code}=${u.factor}${u.prices?.retail !== undefined && u.prices?.retail !== null ? `@${(u.prices.retail / 100).toFixed(2)}` : ''}`).join('; '),
    defaultSaleUnit: p.units.find((u) => u.isDefaultSale)?.code ?? p.baseUnit,
    barcode: p.barcodes.find((b) => b.unitCode === p.baseUnit)?.code ?? '', ...(showCost ? { cost: (p.costCents ?? 0) / 100 } : {}),
    retail: (p.prices?.retail ?? 0) / 100, wholesale: p.prices?.wholesale ? p.prices.wholesale / 100 : '', contractor: p.prices?.contractor ? p.prices.contractor / 100 : '',
    taxRatePercent: p.taxRateBp === null || p.taxRateBp === undefined ? '' : p.taxRateBp / 100, reorderLevel: p.reorderLevel, active: p.active,
    timsHsCode: p.tims?.hsCode ?? '', timsHsName: p.tims?.hsName ?? '',
  }));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="products.csv"');
  res.send(toCsv(rows));
});

/**
 * Imports products (create or update by SKU) from CSV text or from rows the browser read from the Excel
 * template (with an optional uploaded photo per row). Dry-run by default: every row comes back with what will
 * happen or what is wrong, so the review page can show it; nothing is saved unless every row is valid.
 */
const importCell = z.union([z.string(), z.number(), z.boolean(), z.null()]).transform((v) => (v === null ? '' : String(v).trim()));
const importClassification = z.object({
  itemClsCd: z.string().trim().regex(/^\d{1,32}$/).optional(),
  digitaxItemClassCode: z.string().trim().regex(/^[1-9]\d{7}$/).optional(),
}).partial();
router.post('/products-import', requirePermission('products.manage'), async (req, res) => {
  const body = parse(z.object({
    csv: z.string().min(1).max(5_000_000).optional(),
    rows: z.array(z.record(z.string(), importCell)).max(10_000).optional(),
    classification: importClassification.optional(),
    openingWarehouseId: objectId.optional(),
    commit: z.boolean().default(false),
  }).refine((b) => b.csv || b.rows, 'Send a file'), req.body);
  const hasClassification = Boolean(body.classification?.itemClsCd || body.classification?.digitaxItemClassCode);
  if (hasClassification && !req.capabilities!.modules.includes('etims')) throw badRequest('Product classification assignment requires eTIMS to be enabled');
  if (body.classification?.digitaxItemClassCode && !(await IntegrationConfig.exists({ kind: 'etims', provider: 'digitax', enabled: true }))) {
    throw badRequest('DigiTax classification assignment requires an enabled DigiTax integration');
  }
  const rows = body.rows ?? parseCsv(body.csv!);
  if (rows.length > 10000) throw badRequest('Import at most 10,000 rows at a time');
  if (!rows.length) throw badRequest('The file has no products');
  const normalizedHs = (value: string) => /^(?:NO\s*HS\s*CODE|NONE|N\/A)$/i.test(value.trim()) ? '' : value.trim();
  const importedHsCodes = [...new Set(rows.map((r) => normalizedHs((r.timsHsCode ?? r.hsCode ?? '').trim())).filter(Boolean))];
  let g03HsByCode: Map<string, { vatRate: number; exempt: boolean; name: string }> | null = null;
  if (importedHsCodes.length) {
    const g03Configs = await IntegrationConfig.find({ kind: 'tims', provider: 'etr', enabled: true, 'settings.connection': 'tremol_g03' }).sort({ isDefault: -1, createdAt: 1 }).lean();
    const g03Config = g03Configs.find((cfg) => !req.auth!.branchIds.length || !cfg.branchIds?.length || cfg.branchIds.some((id: any) => req.auth!.branchIds.some((branch) => String(branch) === String(id))));
    if (g03Config) {
      try {
        const { codes } = await new EtrProgramTimsAdapter(g03Config as any).readHSCodes();
        g03HsByCode = new Map(codes.filter((item) => item.code).map((item) => [item.code.toUpperCase(), { vatRate: item.vatRate, exempt: item.exempt, name: item.name }]));
      } catch {
        // Product import remains available while the device is offline; rows keep their supplied rate and get a review warning.
      }
    }
  }
  const cats = new Map((await Category.find({}).lean()).map((c) => [c.name.toLowerCase(), c._id]));
  const brands = new Map((await Brand.find({}).lean()).map((b) => [b.name.toLowerCase(), b._id]));
  // Resolve existing SKUs and barcode owners in two bulk reads instead of one query per spreadsheet row.
  const skuInputs = [...new Set(rows.map((r) => (r.sku ?? '').trim()).filter(Boolean))];
  const barcodeInputs = [...new Set(rows.map((r) => (r.barcode ?? '').replace(/\s/g, '')).filter(Boolean))];
  const barcodeSet = new Set(barcodeInputs);
  const [existingProducts, barcodeProducts] = await Promise.all([
    skuInputs.length ? Product.find({ sku: { $in: skuInputs } }, { _id: 1, sku: 1, name: 1, baseUnit: 1, units: 1, barcodes: 1, allowFractional: 1 }).lean() : [],
    barcodeInputs.length ? Product.find({ $or: [{ 'barcodes.code': { $in: barcodeInputs } }, { 'barcodeAliases.code': { $in: barcodeInputs } }] }, { _id: 1, sku: 1, name: 1, baseUnit: 1, barcodes: 1, barcodeAliases: 1 }).lean() : [],
  ]);
  const existingBySku = new Map(existingProducts.map((p) => [p.sku, p]));
  const barcodeOwners = new Map<string, typeof barcodeProducts>();
  const addBarcodeOwner = (code: string, product: typeof barcodeProducts[number]) => barcodeOwners.set(code, [...(barcodeOwners.get(code) ?? []), product]);
  for (const product of barcodeProducts) {
    for (const barcode of product.barcodes ?? []) if (barcodeSet.has(barcode.code)) addBarcodeOwner(barcode.code, product);
    for (const barcode of product.barcodeAliases ?? []) if (barcodeSet.has(barcode.code)) addBarcodeOwner(barcode.code, product);
  }
  const results: { row: number; sku: string; action: 'create' | 'update' | 'error'; error?: string; warnings?: string[] }[] = [];
  const etimsDefaults = {
    ...(body.classification?.itemClsCd ? { itemClsCd: body.classification.itemClsCd } : {}),
    ...(body.classification?.digitaxItemClassCode ? { digitaxItemClassCode: body.classification.digitaxItemClassCode } : {}),
  };
  const toMoney = (v: string | undefined) => (v === undefined || v === '' ? undefined : Math.round(Number(String(v).replace(/[, ]/g, '')) * 100));
  const prepared: { sku: string; data: Record<string, unknown>; exists: boolean; openingStock: number }[] = [];
  const skus = new Map<string, number>();
  const codes = new Map<string, { row: number; name: string; baseUnit: string }>();
  for (const [i, r] of rows.entries()) {
    const rowNo = Number(r._row) || i + 2;
    const sku = (r.sku ?? '').trim();
    try {
      if (!r.name) throw new Error('Name is missing');
      if (!sku) throw new Error('SKU is missing');
      if (skus.has(sku.toLowerCase())) throw new Error(`SKU ${sku} is also on row ${skus.get(sku.toLowerCase())}`);
      skus.set(sku.toLowerCase(), rowNo);
      const existing = existingBySku.get(sku);
      const baseUnit = r.baseUnit ? r.baseUnit.toLowerCase() : existing?.baseUnit ?? 'pc';
      if (existing && r.baseUnit && r.baseUnit.toLowerCase() !== existing.baseUnit.toLowerCase()) {
        throw new Error(`Base unit for existing SKU ${sku} is ${existing.baseUnit}; change it in the product editor after converting its stock`);
      }
      const nums = ['cost', 'retail', 'taxRatePercent', 'reorderLevel', 'openingStock'].filter((k) => r[k] && !Number.isFinite(Number(String(r[k]).replace(/[, ]/g, ''))));
      if (nums.length) throw new Error(`Not a number: ${nums.join(', ')}`);
      const openingStock = r.openingStock === undefined || r.openingStock === '' ? 0 : Number(String(r.openingStock).replace(/[, ]/g, ''));
      if (openingStock < 0) throw new Error('Opening stock cannot be negative');
      const fractionalText = (r.allowFractional ?? '').toLowerCase();
      if (fractionalText && !['yes', 'y', 'true', '1', 'no', 'n', 'false', '0'].includes(fractionalText)) throw new Error('Allow fractional must be Yes or No');
      const allowFractional = fractionalText ? ['yes', 'y', 'true', '1'].includes(fractionalText) : false;
      if (!r.retail || Number(toMoney(r.retail)) <= 0) throw new Error('Selling price is missing');
      const warnings: string[] = [];
      if (openingStock > 0 && existing) warnings.push('Opening stock is only applied to new products; the existing stock balance is unchanged.');
      if (openingStock > 0 && !existing && body.commit && !body.openingWarehouseId) throw new Error('Choose a warehouse for this product’s opening stock');
      const barcode = (r.barcode ?? '').replace(/\s/g, '');
      if (barcode) {
        const rowOwner = codes.get(barcode);
        if (rowOwner && !relatedBarcodeProducts({ name: r.name, baseUnit }, rowOwner)) throw new Error(`Barcode ${barcode} is also on row ${rowOwner.row}; shared codes require the same first name and base unit`);
        if (!rowOwner) codes.set(barcode, { row: rowNo, name: r.name, baseUnit });
        const owners = barcodeOwners.get(barcode) ?? [];
        for (const owner of owners) {
          if (String(owner._id) === String(existing?._id)) continue;
          if (owner.barcodeAliases?.some((b) => b.code === barcode) || !relatedBarcodeProducts({ name: r.name, baseUnit }, owner)) {
            throw new Error(`Barcode ${barcode} already belongs to ${owner.name} (${owner.sku}); shared codes require the same first name and base unit`);
          }
        }
      }
      let categoryId: Types.ObjectId | undefined;
      if (r.category) {
        categoryId = cats.get(r.category.toLowerCase());
        if (!categoryId) {
          warnings.push(`New category "${r.category}"`);
          if (body.commit) {
            const c = await Category.create({ name: r.category });
            categoryId = c._id;
            cats.set(r.category.toLowerCase(), c._id);
          }
        }
      }
      let brandId: Types.ObjectId | undefined;
      if (r.brand) {
        brandId = brands.get(r.brand.toLowerCase());
        if (!brandId) {
          warnings.push(`New brand "${r.brand}"`);
          if (body.commit) {
            const b = await Brand.create({ name: r.brand });
            brandId = b._id;
            brands.set(r.brand.toLowerCase(), b._id);
          }
        }
      }
      const image = r.image && /^\/api\/v1\/files\/[a-f0-9]{32}\.(png|jpg|webp)$/.test(r.image) ? r.image : undefined;
      const parsedUnits: { code: string; name: string; factor: number; prices: Record<string, number>; isDefaultSale: boolean }[] = [];
      const conversionText = (r.unitConversions ?? '').trim();
      if (conversionText) {
        const seenUnits = new Set([baseUnit]);
        for (const entry of conversionText.split(';').map((x) => x.trim()).filter(Boolean)) {
          const match = /^([a-z0-9._-]{1,20})\s*=\s*((?:\d+(?:\.\d*)?)|(?:\.\d+))(?:\s*@\s*((?:\d+(?:\.\d*)?)|(?:\.\d+)))?$/i.exec(entry);
          if (!match) throw new Error(`Invalid unit conversion "${entry}"; use code=factor, e.g. bag=50`);
          const code = match[1]!.toLowerCase();
          const factor = Number(match[2]);
          if (!Number.isFinite(factor) || factor <= 0 || factor > 1e6) throw new Error(`Unit factor for ${code} must be greater than 0 and at most 1,000,000`);
          if (seenUnits.has(code)) throw new Error(`Unit ${code} is listed more than once or matches the base unit`);
          seenUnits.add(code);
          const unitPrice = match[3] === undefined ? undefined : toMoney(match[3]);
          if (unitPrice !== undefined && (!Number.isSafeInteger(unitPrice) || unitPrice <= 0)) throw new Error(`Selling price override for ${code} must be greater than 0`);
          parsedUnits.push({ code, name: code, factor, prices: unitPrice === undefined ? {} : { retail: unitPrice }, isDefaultSale: false });
        }
      }
      const requestedSaleUnit = (r.defaultSaleUnit ?? '').trim().toLowerCase();
      const availableUnitCodes = new Set([baseUnit, ...(parsedUnits.length ? parsedUnits.map((u) => u.code) : (existing?.units ?? []).map((u) => u.code))]);
      if (requestedSaleUnit && !availableUnitCodes.has(requestedSaleUnit)) throw new Error(`Default sale unit ${requestedSaleUnit} is not defined in Additional units`);
      let units: any[] | undefined;
      if (!existing || conversionText) {
        units = [
          { code: baseUnit, name: baseUnit, factor: 1, prices: {}, isDefaultSale: (requestedSaleUnit || baseUnit) === baseUnit, isDefaultPurchase: true },
          ...parsedUnits.map((u) => ({ ...u, isDefaultSale: u.code === requestedSaleUnit })),
        ];
      } else if (requestedSaleUnit) {
        units = (existing.units ?? []).map((u) => ({ ...u, isDefaultSale: u.code === requestedSaleUnit }));
        if (!units.some((u) => u.code === baseUnit)) units.unshift({ code: baseUnit, name: baseUnit, factor: 1, prices: {}, isDefaultSale: requestedSaleUnit === baseUnit, isDefaultPurchase: true });
      }
      const type = (r.type || 'stock').toLowerCase().replace(/[\s-]+/g, '_');
      if (openingStock > 0 && !['stock', ''].includes(type)) throw new Error('Opening stock can only be set for stock items');
      if (openingStock > 0 && !Number.isInteger(openingStock) && !(allowFractional || existing?.allowFractional)) throw new Error('Fractional opening stock requires Allow fractional = Yes');
      const active = (r.active ?? '').toLowerCase();
      const hasTimsHsFields = Object.hasOwn(r, 'timsHsCode') || Object.hasOwn(r, 'timsHsName') || Object.hasOwn(r, 'hsCode') || Object.hasOwn(r, 'hsName');
      const requestedHsCode = (r.timsHsCode ?? r.hsCode ?? '').trim();
      const timsHsCode = normalizedHs(requestedHsCode);
      const requestedHsName = (r.timsHsName ?? r.hsName ?? '').trim();
      let timsHsName = timsHsCode ? requestedHsName : '';
      if (timsHsCode && !/^\d{4}\.\d{2}\.\d{2}$/.test(timsHsCode)) throw new Error('TIMS HS code must use XXXX.XX.XX format, for example 0039.11.00');
      if (timsHsName.length > 20) throw new Error('TIMS HS description can contain at most 20 characters');
      const g03Hs = timsHsCode && g03HsByCode ? g03HsByCode.get(timsHsCode.toUpperCase()) : undefined;
      if (timsHsCode && g03HsByCode && !g03Hs) throw new Error(`HS code ${timsHsCode} is not programmed in the connected G03; choose one from the device list or leave the code blank`);
      if (g03Hs && !timsHsName) timsHsName = g03Hs.name;
      if (timsHsCode && !g03HsByCode) warnings.push('Could not read the connected G03 HS list; the spreadsheet VAT rate was kept. Refresh the device list and confirm this product rate before fiscal signing.');
      if (g03Hs && r.taxRatePercent !== undefined && r.taxRatePercent !== '' && Math.abs(Number(r.taxRatePercent) - g03Hs.vatRate) > 0.001) {
        warnings.push(`VAT rate changed from ${Number(r.taxRatePercent).toFixed(2)}% to the connected G03 HS rate ${g03Hs.vatRate.toFixed(2)}%.`);
      }
      const effectiveTaxRateBp = g03Hs
        ? Math.round(g03Hs.vatRate * 100)
        : r.taxRatePercent === undefined || r.taxRatePercent === '' ? null : Math.round(Number(r.taxRatePercent) * 100);
      const data: Record<string, unknown> = {
        name: r.name, barcodeFamily: productBarcodeFamily(r.name), type: ['stock', 'service', 'non_stock'].includes(type) ? type : 'stock', baseUnit,
        ...(units ? { units } : {}),
        ...(categoryId ? { categoryId } : {}), ...(brandId ? { brandId } : {}), ...(r.description ? { description: r.description } : {}),
        ...(req.auth!.permissions.has('products.cost') && r.cost !== undefined && r.cost !== '' ? { costCents: toMoney(r.cost) } : {}),
        'prices.retail': toMoney(r.retail),
        ...(r.wholesale ? { 'prices.wholesale': toMoney(r.wholesale) } : {}), ...(r.contractor ? { 'prices.contractor': toMoney(r.contractor) } : {}),
        taxRateBp: effectiveTaxRateBp,
        ...(hasTimsHsFields ? {
          'tims.hsCode': timsHsCode,
          'tims.hsName': timsHsName,
          ...(g03Hs ? { 'tims.taxCode': g03Hs.vatRate === 0 ? (g03Hs.exempt ? 'E' : 'C') : '' } : {}),
        } : {}),
        reorderLevel: Number(r.reorderLevel || 0),
        active: !['false', 'no', 'n', '0', 'inactive'].includes(active),
        ...(fractionalText ? { allowFractional } : {}),
        ...(image ? { images: [image] } : {}),
      };
      if (barcode) data.barcodes = [{ code: barcode, unitCode: baseUnit }];
      prepared.push({ sku, data, exists: Boolean(existing), openingStock });
      results.push({ row: rowNo, sku, action: existing ? 'update' : 'create', ...(warnings.length ? { warnings } : {}) });
    } catch (e: any) {
      results.push({ row: rowNo, sku, action: 'error', error: e.message });
    }
  }
  const errors = results.filter((r) => r.action === 'error').length;
  if (body.commit && errors === 0) {
    if (prepared.some((p) => !p.exists && p.openingStock > 0) && body.openingWarehouseId && !(await Warehouse.exists({ _id: body.openingWarehouseId }))) throw notFound('Warehouse');
    await withTransaction(async () => {
      await lockBarcodeWrites();
      for (const p of prepared) {
        const old = existingBySku.get(p.sku);
        await assertUnique({
          sku: p.sku, name: String(p.data.name), baseUnit: String(p.data.baseUnit),
          plu: (p.data.plu as string | null | undefined) ?? old?.plu,
          barcodes: (p.data.barcodes as { code: string }[] | undefined) ?? old?.barcodes ?? [],
        }, old?._id);
        if (p.exists) await Product.updateOne({ sku: p.sku }, {
          $set: { ...p.data, ...(etimsDefaults.itemClsCd ? { 'etims.itemClsCd': etimsDefaults.itemClsCd } : {}), ...(etimsDefaults.digitaxItemClassCode ? { 'etims.digitaxItemClassCode': etimsDefaults.digitaxItemClassCode } : {}) },
          ...(hasClassification ? { $unset: { 'etims.registeredAt': 1, 'etims.error': 1 } } : {}),
        });
        else {
          const { 'prices.retail': retail, 'prices.wholesale': wholesale, 'prices.contractor': contractor, 'tims.hsCode': timsHsCode, 'tims.hsName': timsHsName, 'tims.taxCode': timsTaxCode, ...rest } = p.data as any;
          if (timsHsCode !== undefined || timsHsName !== undefined || timsTaxCode !== undefined) rest.tims = { hsCode: timsHsCode ?? '', hsName: timsHsName ?? '', ...(timsTaxCode !== undefined ? { taxCode: timsTaxCode } : {}) };
          const [product] = await Product.create([{ sku: p.sku, units: (p.data.units as any[]) ?? [{ code: p.data.baseUnit, name: p.data.baseUnit, factor: 1, isDefaultSale: true, isDefaultPurchase: true }], prices: { retail, wholesale, contractor }, ...rest, ...(hasClassification ? { etims: etimsDefaults } : {}) }]);
          if (p.openingStock > 0 && body.openingWarehouseId) {
            const stockInput = { productId: product._id, warehouseId: body.openingWarehouseId, qty: p.openingStock, unitCostCents: product.costCents ?? 0, reason: 'Opening stock from product import', ref: { type: 'Product', id: product._id, number: product.sku }, userId: req.auth!.userId };
            if (env().DEPLOYMENT_MODE === 'hq' && !(await ownsWarehouse(body.openingWarehouseId))) await requestRemoteStock(stockInput);
            else await applyMovement({ product, ...stockInput, type: 'opening' });
          }
        }
      }
    });
    if (hasClassification && req.capabilities!.modules.includes('etims')) {
      const imported = await Product.find({ sku: { $in: prepared.map((p) => p.sku) } }, { _id: 1 }).lean();
      await Promise.all(imported.map((p) => queueItemRegistration(p._id, req.capabilities!)));
    }
    await audit(req, { action: 'product.imported', details: { rows: prepared.length, created: results.filter((r) => r.action === 'create').length, updated: results.filter((r) => r.action === 'update').length } });
  }
  res.json({ data: { committed: body.commit && errors === 0, errors, results } });
});

export const catalogRoutes = router;
