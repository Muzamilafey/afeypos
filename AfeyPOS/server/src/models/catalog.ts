import { Schema } from 'mongoose';
import { ObjectId, tenantModel } from './common.js';

const categorySchema = new Schema(
  { name: { type: String, required: true }, parentId: { type: ObjectId, ref: 'Category' }, color: String, sortOrder: { type: Number, default: 0 }, active: { type: Boolean, default: true } },
  { timestamps: true },
);
categorySchema.index({ tenantId: 1, name: 1 }, { unique: true });
export const Category = tenantModel('Category', categorySchema);

const brandSchema = new Schema({ name: { type: String, required: true } }, { timestamps: true });
brandSchema.index({ tenantId: 1, name: 1 }, { unique: true });
export const Brand = tenantModel('Brand', brandSchema);

/** Units of measure offered when setting up products (pc, kg, litre, carton...). Products keep their own conversions. */
const unitSchema = new Schema(
  { code: { type: String, required: true, trim: true, lowercase: true }, name: { type: String, required: true, trim: true }, allowFractional: { type: Boolean, default: false }, active: { type: Boolean, default: true } },
  { timestamps: true },
);
unitSchema.index({ tenantId: 1, code: 1 }, { unique: true });
export const UnitOfMeasure = tenantModel('UnitOfMeasure', unitSchema);

const priceMapSchema = new Schema(
  { retail: Number, wholesale: Number, contractor: Number },
  { _id: false },
);

const productUnitSchema = new Schema(
  {
    code: { type: String, required: true },
    name: { type: String, required: true },
    /** Number of base units in this unit (carton of 24 => 24, foot when base is metre => 0.3048). */
    factor: { type: Number, required: true, min: 0.000001 },
    prices: { type: priceMapSchema, default: () => ({}) },
    isDefaultSale: { type: Boolean, default: false },
    isDefaultPurchase: { type: Boolean, default: false },
  },
  { _id: false },
);

const productSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    /** Normalized first name token, used to present related same-barcode products together. */
    barcodeFamily: { type: String, index: false },
    sku: { type: String, required: true, trim: true },
    type: { type: String, enum: ['stock', 'service', 'non_stock'], default: 'stock' },
    categoryId: { type: ObjectId, ref: 'Category' },
    brandId: { type: ObjectId, ref: 'Brand' },
    description: String,
    images: { type: [String], default: [] },
    baseUnit: { type: String, required: true, default: 'pc' },
    units: { type: [productUnitSchema], default: [] },
    barcodes: { type: [{ code: { type: String, required: true }, unitCode: { type: String, required: true }, _id: false }], default: [] },
    /** Short Code 128 codes printed as linked aliases when an existing barcode cannot fit a label safely. */
    barcodeAliases: { type: [{ code: { type: String, required: true }, sourceCode: { type: String, required: true }, unitCode: { type: String, required: true }, _id: false }], default: [] },
    costCents: { type: Number, default: 0 },
    prices: { type: priceMapSchema, default: () => ({}) },
    priceTiers: { type: [{ priceList: String, minQty: Number, priceCents: Number, _id: false }], default: [] },
    minOrderQty: { type: Number, default: 0 },
    taxRateBp: { type: Number, default: null },
    trackStock: { type: Boolean, default: true },
    trackBatches: { type: Boolean, default: false },
    trackSerials: { type: Boolean, default: false },
    allowFractional: { type: Boolean, default: false },
    reorderLevel: { type: Number, default: 0 },
    reorderQty: { type: Number, default: 0 },
    attributes: { type: Schema.Types.Mixed, default: {} },
    warrantyMonths: { type: Number, default: 0 },
    /** Online shop: listed when enabled; description and featured flag for the shop pages. */
    online: { enabled: { type: Boolean, default: false }, description: String, featured: { type: Boolean, default: false }, compareAtCents: Number, badge: String },
    requiresPrescription: { type: Boolean, default: false },
    ageRestricted: { type: Boolean, default: false },
    minAge: { type: Number, default: 18 },
    soldByWeight: { type: Boolean, default: false },
    plu: String,
    /** How it is sold (unit, weight, volume, length, area, pack, multi_uom, variants); set by the product wizard. */
    sellingMethod: { type: String, enum: ['unit', 'weight', 'volume', 'length', 'area', 'pack', 'multi_uom', 'variants'] },
    /** Lowest price per base unit the till may sell at; going lower needs a manager (prices.manage). */
    minPriceCents: { type: Number, default: null },
    /** Branch-specific base-unit prices; override the product's prices at that branch's tills. */
    branchPrices: { type: [{ branchId: { type: ObjectId, ref: 'Branch', required: true }, retail: Number, wholesale: Number, _id: false }], default: [] },
    maxStock: { type: Number, default: 0 },
    /** Base-unit quantity on one line from which a retail sale gets the wholesale price (0 = never). */
    wholesaleMinQty: { type: Number, default: 0 },
    /** Shelf / bin location in the store, e.g. "A3-2". */
    binLocation: String,
    supplierId: { type: ObjectId, ref: 'Supplier' },
    /** Label scales this product is sent to (when a scale only takes assigned products). */
    scaleIds: { type: [ObjectId], default: undefined },
    /** Shelf label and scale label preferences. */
    label: { copies: { type: Number, default: 1 }, showPrice: { type: Boolean, default: true }, template: String },
    parentId: { type: ObjectId, ref: 'Product' },
    variantAttributes: { type: Schema.Types.Mixed },
    active: { type: Boolean, default: true },
    /**
     * KRA eTIMS item registration. itemClsCd is KRA's item classification code. The eTIMS tax type follows
     * the OSCU/VSCU scheme; TIMS G03 VAT letters are kept separately in the tims object below.
     */
    etims: {
      itemCd: String,
      itemClsCd: String,
      /** Separate 8-digit UNSPSC-based DigiTax class; itemClsCd remains the 10-digit KRA OSCU/VSCU class. */
      digitaxItemClassCode: String,
      taxTyCd: { type: String, enum: ['A', 'B', 'C', 'D', 'E'] },
      itemTyCd: { type: String, enum: ['1', '2', '3'] },
      originNationCd: String,
      pkgUnitCd: String,
      qtyUnitCd: String,
      registeredAt: Date,
      /** Per-DigiTax-configuration item IDs; one business may use several branch API keys. */
      digitaxItems: { type: [{ configId: ObjectId, itemId: String, etimsItemCode: String, status: String, registeredAt: Date, error: String, response: Schema.Types.Mixed, barcode: String, creationMayHaveReached: Boolean, _id: false }], default: undefined },
      error: String,
      /** When true the item is NOT sent to KRA eTIMS (not registered, and its lines are left off fiscal invoices). */
      doNotSend: { type: Boolean, default: false },
    },
    /** Shared fiscal eligibility, so an excluded SKU is omitted from TIMS and every eTIMS provider. */
    fiscal: { doNotSend: { type: Boolean, default: false } },
    /** TIMS tax mapping is kept separate from OSCU/VSCU item classification. */
    tims: {
      taxCode: { type: String, enum: ['A', 'B', 'C', 'D', 'E'] },
      hsCode: { type: String, trim: true, maxlength: 20 },
      hsName: { type: String, trim: true, maxlength: 20 },
    },
  },
  { timestamps: true },
);
productSchema.index({ tenantId: 1, sku: 1 }, { unique: true });
productSchema.index(
  { tenantId: 1, 'barcodes.code': 1 },
  { name: 'tenant_barcode_lookup', partialFilterExpression: { 'barcodes.code': { $exists: true } } },
);
productSchema.index(
  { tenantId: 1, 'barcodeAliases.code': 1 },
  { unique: true, partialFilterExpression: { 'barcodeAliases.code': { $exists: true } } },
);
productSchema.index({ tenantId: 1, plu: 1 }, { unique: true, partialFilterExpression: { plu: { $type: 'string' } } });
productSchema.index({ tenantId: 1, name: 'text', sku: 'text' });
productSchema.index({ tenantId: 1, categoryId: 1, active: 1 });
export const Product = tenantModel('Product', productSchema);
export type ProductDoc = InstanceType<typeof Product>;

const customerPriceSchema = new Schema(
  { customerId: { type: ObjectId, required: true }, productId: { type: ObjectId, required: true }, unitCode: { type: String, required: true }, priceCents: { type: Number, required: true } },
  { timestamps: true },
);
customerPriceSchema.index({ tenantId: 1, customerId: 1, productId: 1, unitCode: 1 }, { unique: true });
export const CustomerPrice = tenantModel('CustomerPrice', customerPriceSchema);

const promotionSchema = new Schema(
  {
    name: { type: String, required: true },
    kind: { type: String, enum: ['percent', 'fixed_price'], required: true },
    /** percent: basis points off; fixed_price: promotional unit price (base unit) in cents */
    value: { type: Number, required: true },
    productIds: { type: [ObjectId], default: [] },
    categoryIds: { type: [ObjectId], default: [] },
    branchIds: { type: [ObjectId], default: [] },
    couponCode: { type: String, uppercase: true, trim: true },
    minQty: { type: Number, default: 0 },
    startsAt: Date,
    endsAt: Date,
    active: { type: Boolean, default: true },
    maxUses: Number,
    uses: { type: Number, default: 0 },
  },
  { timestamps: true },
);
promotionSchema.index({ tenantId: 1, couponCode: 1 }, { unique: true, partialFilterExpression: { couponCode: { $type: 'string' } } });
export const Promotion = tenantModel('Promotion', promotionSchema);
