import { Router, type Request } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { Types } from 'mongoose';
import { CASHIER_PAGE_OPTIONS, PAYMENT_METHOD_OPTIONS, MODULES, PAYMENT_PROVIDER_INFO, RECEIPT_TEMPLATES, mergeCheckoutRules, mergeReceipt, PAYMENT_PROVIDERS, PERMISSIONS, TENANT_ROLES, type ModuleKey, type PaymentProviderKey } from '@afeypos/shared';
import {
  AuditLog, Branch, Counter, IntegrationConfig, NotificationLog, NotificationTemplate, Tenant, Till, User, Warehouse, RepairTicket, Shift,
} from '../../models/index.js';
import { idParam, objectId, pagination, parse, positiveCents } from '../../http/validate.js';
import { requireIntegrationPin, requireModule, requirePermission, signedIn } from '../../http/auth.js';
import { AppError, badRequest, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { audit, auditSignature, auditSigningText } from '../../lib/audit.js';
import { hashPassword, pinLookupHash, verifyPassword } from '../../lib/crypto.js';
import { runAsPlatform } from '../../lib/context.js';
import { documentCounterKey, documentYear, nextDocumentNumber } from '../../lib/numbering.js';
import { env } from '../../config/env.js';
import { etimsGateway, hurryFiscalQueue, pauseFiscalQueue, sweepFiscalQueue } from '../etims/service.js';
import { hurryTimsQueue, pauseTimsQueue, sweepTimsQueue } from '../tims/service.js';
import { DigitaxClient } from '../../integrations/digitax/client.js';
import { assertVscuAddress } from '../../integrations/etims/client.js';
import { revokeAllSessions } from '../auth/service.js';
import { passwordSchema } from '../tenants/provisioning.js';
import { nextEmployeeNo } from '../staff/cards.js';
import { capabilitiesFor } from '../tenants/capabilities.js';
import { openSecrets, presentConfig, sealSecrets } from '../integrations/configs.js';
import { gatewayCallbackUrl, paymentGatewayFor } from '../payments/gateways.js';
import { createSmsProvider } from '../../integrations/sms/index.js';
import { createEmailProvider } from '../../integrations/email/index.js';
import { MetaWhatsAppCloudProvider } from '../../integrations/whatsapp/cloud.js';
import { c2bShortCodeOf, callbackUrlProblems, callbackUrls, gatewayFor, handleC2B, mpesaParts } from '../payments/mpesa.js';
import { explainC2BError } from '../../integrations/mpesa/daraja.js';
import { notify } from '../notifications/service.js';
import { DEFAULT_TEMPLATES } from '../notifications/templates.js';
import { receiptContext, renderReceiptHtml, renderReceiptText, sampleSale } from '../hardware/receipt.js';
import { PaymentIntent, Sale, SaleReturn, SalesDocument } from '../../models/index.js';
import { withTransaction } from '../../db/connection.js';
import { checkUserAccessChange, roleRoutes } from './roles.js';
import { FISCAL_OPEN } from '../../integrations/fiscal/adapter.js';
import { EtrProgramTimsAdapter } from '../../integrations/tims/etrProgram.js';
import { logFiscal } from '../etims/fiscal.js';

const showKeys = ['logo', 'tagline', 'address', 'phone', 'email', 'taxPin', 'cashier', 'till', 'branch', 'customer', 'sku', 'unitPrice', 'itemCount', 'taxSummary', 'savings', 'loyalty', 'barcode', 'qr', 'poweredBy'] as const;
const salesHistoryClearBlockedStatuses = ['pending', 'processing', 'awaiting_confirmation', 'device_disconnected', 'requires_reconciliation', 'signed'];
const salesHistoryPinLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 5, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: { code: 'RATE_LIMITED', message: 'Too many PIN attempts. Wait 15 minutes and try again.' } } });
const receiptSchema = z.object({
  template: z.enum(RECEIPT_TEMPLATES),
  paper: z.enum(['80mm', '58mm']),
  fontSize: z.enum(['small', 'normal', 'large']),
  title: z.string().trim().max(40),
  show: z.object(Object.fromEntries(showKeys.map((k) => [k, z.boolean()])) as Record<(typeof showKeys)[number], z.ZodBoolean>).partial(),
  customFields: z.array(z.object({ label: z.string().trim().max(30), value: z.string().trim().max(80), position: z.enum(['top', 'bottom']) })).max(12),
  message: z.string().max(300),
  returnPolicy: z.string().max(400),
}).partial();

const router = Router();

// ---------- business settings & modules ----------
const settingsSchema = z.object({
  name: z.string().trim().min(2).max(120),
  contact: z.object({ email: z.string().email().optional(), phone: z.string().max(30).optional(), address: z.string().max(300).optional() }),
  settings: z
    .object({
      currency: z.string().length(3),
      timezone: z.string().max(60),
      locale: z.string().max(20),
      taxPin: z.string().max(40),
      defaultTaxRateBp: z.number().int().min(0).max(10000),
      pricesIncludeTax: z.boolean(),
      allowNegativeStock: z.boolean(),
      requireOpenShift: z.boolean(),
      cashierDiscountLimitBp: z.number().int().min(0).max(10000),
      receiptHeader: z.string().max(200),
      receiptFooter: z.string().max(300),
      stkPendingTimeoutSeconds: z.number().int().min(60).max(900),
      variableWeight: z.object({ enabled: z.boolean(), prefixes: z.array(z.string().regex(/^\d{2}$/)), itemCodeLength: z.number().int().min(4).max(6), valueLength: z.number().int().min(4).max(6), valueType: z.enum(['weight', 'price']), valueDecimals: z.number().int().min(0).max(3) }).partial(),
      loyalty: z.object({ pointsPerUnitCents: z.number().int().positive(), pointValueCents: z.number().int().positive() }).partial(),
      restrictedSaleHours: z.object({ start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).or(z.literal('')), end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).or(z.literal('')) }).partial(),
      dailyReportEmails: z.array(z.string().email()).max(5),
      logoFileId: z.string().regex(/^[a-f0-9]{32}\.(png|jpg|webp)$/).or(z.literal('')),
      simulatorReceiptQrFileId: z.string().regex(/^[a-f0-9]{32}\.png$/).or(z.literal('')),
      simulatorReceiptSerialNumber: z.string().trim().max(40),
      appIcon: z.object({ source: z.string().regex(/^[a-f0-9]{32}\.(png|jpg|webp)$/), i192: z.string().regex(/^[a-f0-9]{32}\.png$/), i512: z.string().regex(/^[a-f0-9]{32}\.png$/), m512: z.string().regex(/^[a-f0-9]{32}\.png$/) }).nullable(),
      tagline: z.string().max(120),
      creditReminders: z.object({ enabled: z.boolean(), overdueDays: z.number().int().min(1).max(180) }).partial(),
      staffLogin: z.object({ cardRequiresPin: z.boolean() }).partial(),
      store: z.object({ enabled: z.boolean(), branchId: objectId.nullable(), warehouseId: objectId.nullable(), pickup: z.boolean(), delivery: z.boolean(), deliveryAreas: z.array(z.object({ name: z.string().trim().min(1).max(60), feeCents: z.number().int().min(0) })).max(50), deliveryFeeCents: z.number().int().min(0), freeDeliveryAboveCents: z.number().int().min(0), minOrderCents: z.number().int().min(0), payOnDelivery: z.boolean(), mpesa: z.boolean(), notifyPhone: z.string().max(20), contactPhone: z.string().max(20), announcement: z.string().max(200), hours: z.string().max(120), mpesaConfigId: objectId.nullable(), gatewayConfigId: objectId.nullable(), publicUrl: z.string().trim().url().max(200).or(z.literal('')) }).partial(),
      crm: z.object({ tiers: z.array(z.object({ name: z.string().trim().min(1).max(30), minSpendCents: z.number().int().min(0) })).min(1).max(8), birthdayGreeting: z.object({ enabled: z.boolean(), channel: z.enum(['sms', 'email']), offer: z.string().max(200) }).partial() }).partial(),
      expenses: z.object({ approvalAboveCents: z.number().int().min(0) }).partial(),
      returns: z.object({ windowDays: z.number().int().min(0).max(365), approvalAboveCents: z.number().int().min(0), restockByDefault: z.boolean() }).partial(),
    })
    .partial(),
}).partial();

router.get('/settings/business', requirePermission('settings.manage'), async (req, res) => {
  const t = await runAsPlatform(() => Tenant.findById(req.tenant!._id).lean());
  res.json({ data: { id: t!._id, name: t!.name, slug: t!.slug, businessType: req.capabilities!.businessType, status: t!.status, deploymentMode: env().DEPLOYMENT_MODE, contact: t!.contact, settings: t!.settings, enabledModules: t!.enabledModules, disabledModules: t!.disabledModules, capabilities: req.capabilities, callbackUrls: callbackUrls(t!._id, t!.callbackToken) } });
});

router.patch('/settings/business', requirePermission('settings.manage'), async (req, res) => {
  const body = parse(settingsSchema, req.body);
  if (body.settings && (Object.prototype.hasOwnProperty.call(body.settings, 'simulatorReceiptQrFileId') || Object.prototype.hasOwnProperty.call(body.settings, 'simulatorReceiptSerialNumber')) && !req.auth!.roles.some((r) => r === 'tenant_owner' || r === 'business_admin')) {
    throw forbidden('Only owners and business administrators can change simulator receipt details');
  }
  const set: Record<string, unknown> = {};
  if (body.name) set.name = body.name;
  if (body.contact) for (const [k, v] of Object.entries(body.contact)) set[`contact.${k}`] = v;
  if (body.settings) {
    for (const [k, v] of Object.entries(body.settings)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) for (const [k2, v2] of Object.entries(v)) set[`settings.${k}.${k2}`] = v2;
      else set[`settings.${k}`] = v;
    }
  }
  const t = await runAsPlatform(() => Tenant.findByIdAndUpdate(req.tenant!._id, { $set: set }, { new: true, runValidators: true }).lean());
  await audit(req, { action: 'settings.updated', entity: 'Tenant', entityId: req.tenant!._id, details: { fields: Object.keys(set) } });
  res.json({ data: t });
});

// ---------- receipts ----------
const receiptBody = z.object({ receipt: receiptSchema, receiptHeader: z.string().max(200).optional(), receiptFooter: z.string().max(300).optional() });

router.get('/settings/receipt', requirePermission('settings.manage'), async (req, res) => {
  const t = await runAsPlatform(() => Tenant.findById(req.tenant!._id).lean());
  res.json({ data: { receipt: mergeReceipt(t!.settings?.receipt), receiptHeader: t!.settings?.receiptHeader ?? '', receiptFooter: t!.settings?.receiptFooter ?? '' } });
});

router.put('/settings/receipt', requirePermission('settings.manage'), async (req, res) => {
  const body = parse(receiptBody, req.body);
  const receipt = mergeReceipt(body.receipt);
  const set: Record<string, unknown> = { 'settings.receipt': receipt };
  if (body.receiptHeader !== undefined) set['settings.receiptHeader'] = body.receiptHeader;
  if (body.receiptFooter !== undefined) set['settings.receiptFooter'] = body.receiptFooter;
  const t = await runAsPlatform(() => Tenant.findByIdAndUpdate(req.tenant!._id, { $set: set }, { new: true }).lean());
  await audit(req, { action: 'settings.receipt_updated', entity: 'Tenant', entityId: req.tenant!._id, details: { template: receipt.template, paper: receipt.paper } });
  res.json({ data: { receipt: mergeReceipt(t!.settings?.receipt), receiptHeader: t!.settings?.receiptHeader ?? '', receiptFooter: t!.settings?.receiptFooter ?? '' } });
});

/** Start a new, collision-safe receipt series. The first receipt in the new series is numbered 1. */
router.post('/settings/receipt-numbering/reset', requirePermission('settings.manage'), async (req, res) => {
  if (!req.auth!.roles.includes('tenant_owner') && !req.auth!.roles.includes('business_admin')) throw forbidden('Only owners and administrators can reset receipt numbering');
  const year = documentYear(new Date(), req.tenant?.settings?.timezone ?? 'Africa/Nairobi');
  const counter = await Counter.findOneAndUpdate({ key: documentCounterKey('sale', year) }, { $inc: { generation: 1 }, $set: { seq: 0, resetAt: new Date() } }, { upsert: true, new: true });
  await audit(req, { action: 'settings.receipt_numbering_reset', entity: 'Counter', entityId: counter!._id, details: { series: counter!.generation, nextReceipt: 1 } });
  res.json({ data: { series: counter!.generation, nextReceipt: 1 } });
});

function requireSalesHistoryAdmin(req: Request) {
  if (!req.auth!.roles.some((r) => r === 'tenant_owner' || r === 'business_admin')) throw forbidden('Only owners and administrators can delete sales history');
  if (req.auth!.branchIds.length) throw forbidden('Use an owner or administrator account with access to all branches to delete all sales history');
}

async function salesHistoryClearPreview() {
  const [sales, returns, linkedDocuments] = await Promise.all([
    Sale.countDocuments({}),
    SaleReturn.countDocuments({}),
    SalesDocument.countDocuments({ $or: [{ saleId: { $type: 'objectId' } }, { convertedSaleId: { $type: 'objectId' } }] }),
  ]);
  const [blockedSales, blockedReturns] = await Promise.all([
    Sale.countDocuments({ $or: [{ 'etims.status': { $in: salesHistoryClearBlockedStatuses } }, { 'tims.status': { $in: salesHistoryClearBlockedStatuses } }] }),
    SaleReturn.countDocuments({ $or: [{ 'etims.status': { $in: salesHistoryClearBlockedStatuses } }, { 'tims.status': { $in: salesHistoryClearBlockedStatuses } }] }),
  ]);
  return { sales, returns, linkedDocuments, fiscalRecordsToReconcile: blockedSales + blockedReturns };
}

router.get('/settings/sales-history/clear-preview', requirePermission('settings.manage'), async (req, res) => {
  requireSalesHistoryAdmin(req);
  res.json({ data: await salesHistoryClearPreview() });
});

router.post('/settings/sales-history/clear', requirePermission('settings.manage'), salesHistoryPinLimiter, async (req, res) => {
  requireSalesHistoryAdmin(req);
  const body = parse(z.object({ pin: z.string().regex(/^\d{4,8}$/), confirmation: z.literal('DELETE SALES HISTORY') }), req.body);
  const admin = await User.findById(req.auth!.userId).select('+pinHash');
  if (!admin?.pinHash) throw badRequest('Set your administrator PIN in Settings → Staff before deleting sales history');
  if (!(await verifyPassword(body.pin, admin.pinHash))) throw forbidden('Incorrect administrator PIN');

  let cleared = { sales: 0, returns: 0 };
  await withTransaction(async () => {
    const preview = await salesHistoryClearPreview();
    if (preview.fiscalRecordsToReconcile) {
      throw new AppError(409, 'SALES_HISTORY_FISCAL_RECORDS', preview.fiscalRecordsToReconcile + ' sales or returns still have a signed, queued, or uncertain TIMS/eTIMS status. Reconcile those first; their records cannot be removed safely.');
    }
    if (preview.linkedDocuments) {
      throw new AppError(409, 'SALES_HISTORY_LINKED_DOCUMENTS', preview.linkedDocuments + ' sales orders or invoices are linked to sales. Resolve those document links before clearing sales history.');
    }
    const [returnDelete, saleDelete] = await Promise.all([SaleReturn.deleteMany({}), Sale.deleteMany({})]);
    cleared = { sales: saleDelete.deletedCount ?? 0, returns: returnDelete.deletedCount ?? 0 };
    await audit(req, {
      action: 'settings.sales_history_deleted', entity: 'Sale',
      details: { salesDeleted: cleared.sales, returnsDeleted: cleared.returns, fiscalRecordsPreserved: true, cashAndStockLedgersPreserved: true, zReportsPreserved: true },
    });
  });
  res.json({ data: cleared });
});

/** Renders unsaved receipt settings on a sample sale (or a real one), exactly as it will print. */
router.post('/settings/receipt/preview', requirePermission('settings.manage'), async (req, res) => {
  const body = parse(receiptBody.extend({ format: z.enum(['html', 'text']).default('html'), sample: z.enum(['sample', 'latest']).default('sample') }), req.body);
  const tenant: any = await runAsPlatform(() => Tenant.findById(req.tenant!._id).lean());
  const t = { ...tenant, settings: { ...tenant.settings, receiptHeader: body.receiptHeader ?? tenant.settings?.receiptHeader, receiptFooter: body.receiptFooter ?? tenant.settings?.receiptFooter } };
  const real = body.sample === 'latest' ? await Sale.findOne({ status: { $ne: 'voided' } }).sort({ completedAt: -1 }).lean() : null;
  const sale: any = real ?? sampleSale();
  const ctx = real ? await receiptContext(tenant, real) : { ...(await receiptContext(tenant, {})), cashierName: 'Jane W.', tillName: 'Till 1 (T1)', branchName: 'Main branch', customer: { name: 'Peter Otieno', phone: '0712 345 678', points: 248 } };
  const opts = { ...ctx, settings: mergeReceipt(body.receipt) };
  if (body.format === 'text') res.type('text').send(renderReceiptText(t, sale, opts));
  else res.type('html').send(renderReceiptHtml(t, sale, opts));
});

// ---------- checkout rules and card terminals ----------
const bp = z.number().int().min(0).max(10000);
const rulesSchema = z.object({
  items: z.object({ removeNeedsApproval: z.boolean(), reduceQtyNeedsApproval: z.boolean(), clearNeedsApproval: z.boolean(), holdAllowed: z.boolean(), maxQtyPerLine: z.number().int().min(0).max(100000) }).partial(),
  discounts: z.object({ allowed: z.boolean(), lineLimitBp: bp, saleLimitBp: bp, universalLimitBp: bp, maxAmountCents: positiveCents }).partial(),
  shifts: z.object({ required: z.boolean(), minOpeningFloatCents: positiveCents, blindClose: z.boolean(), closeNeedsApproval: z.boolean(), maxCashInDrawerCents: positiveCents, oneOpenShiftPerCashier: z.boolean() }).partial(),
  mpesa: z.object({ watchTillPayments: z.boolean(), autoComplete: z.boolean() }).partial(),
  pricing: z.object({ wholesaleAtTill: z.boolean(), cashierDeskAtWholesale: z.boolean(), cashierDeskAtTill: z.boolean(), cashierOrderMode: z.enum(['record', 'print']), wholesaleNeedsApproval: z.boolean(), wholesaleByQuantity: z.boolean(), roundToWholeShilling: z.boolean() }).partial(),
  kra: z.object({ waitSeconds: z.number().int().min(0).max(120), printUnsigned: z.boolean() }).partial(),
  security: z.object({ lockAfterMinutes: z.number().int().min(0).max(240) }).partial(),
  display: z.object({ productGrid: z.boolean() }).partial(),
  transfers: z.object({ approvalRequired: z.boolean() }).partial(),
  customer: z.object({ phone: z.enum(['off', 'ask', 'mpesa', 'both']), createFromPhone: z.boolean(), awardLoyalty: z.boolean(), required: z.boolean() }).partial(),
  cashierPages: z.array(z.enum(CASHIER_PAGE_OPTIONS.map((p) => p.key) as [string, ...string[]])).max(CASHIER_PAGE_OPTIONS.length),
  paymentMethods: z.array(z.enum(PAYMENT_METHOD_OPTIONS.map((p) => p.key) as [string, ...string[]])).min(1, 'Keep at least one way to pay').max(PAYMENT_METHOD_OPTIONS.length),
}).partial();
const terminalsSchema = z.array(z.object({ name: z.string().trim().min(1).max(40), bank: z.string().trim().max(40), terminalId: z.string().trim().max(40) })).max(30);
const presentRules = (t: any) => ({ rules: mergeCheckoutRules(t.settings?.checkoutRules, t.settings ?? {}), cardTerminals: t.settings?.cardTerminals ?? [] });

router.get('/settings/checkout-rules', requirePermission('settings.manage'), async (req, res) => {
  const t = await runAsPlatform(() => Tenant.findById(req.tenant!._id).lean());
  res.json({ data: presentRules(t) });
});

router.put('/settings/checkout-rules', requirePermission('settings.manage'), async (req, res) => {
  const body = parse(z.object({ rules: rulesSchema, cardTerminals: terminalsSchema.optional() }), req.body);
  const current = mergeCheckoutRules(req.tenant!.settings?.checkoutRules, req.tenant!.settings ?? {});
  const rules = mergeCheckoutRules({ ...current, ...body.rules, items: { ...current.items, ...body.rules.items }, discounts: { ...current.discounts, ...body.rules.discounts }, shifts: { ...current.shifts, ...body.rules.shifts }, mpesa: { ...current.mpesa, ...body.rules.mpesa }, pricing: { ...current.pricing, ...body.rules.pricing }, kra: { ...current.kra, ...body.rules.kra }, security: { ...current.security, ...body.rules.security }, display: { ...current.display, ...body.rules.display }, transfers: { ...current.transfers, ...body.rules.transfers }, customer: { ...current.customer, ...body.rules.customer } });
  // The older single settings stay in step for anything that still reads them.
  const set: Record<string, unknown> = { 'settings.checkoutRules': rules, 'settings.requireOpenShift': rules.shifts.required, 'settings.cashierDiscountLimitBp': rules.discounts.saleLimitBp };
  if (body.cardTerminals) set['settings.cardTerminals'] = body.cardTerminals;
  const t = await runAsPlatform(() => Tenant.findByIdAndUpdate(req.tenant!._id, { $set: set }, { new: true }).lean());
  await audit(req, { action: 'settings.checkout_rules_updated', entity: 'Tenant', entityId: req.tenant!._id, details: { rules } });
  res.json({ data: presentRules(t) });
});

// ---------- till buttons: icon, picture, label and colours of the checkout buttons and More actions ----------
const TILL_BUTTON_KEYS = [
  'mpesa', 'cash', 'card', 'loyalty', 'voucher', 'customer', 'hold', 'more',
  'qty', 'ldisc', 'del', 'gdisc', 'resume', 'browse', 'endshift', 'drawer', 'drop', 'display', 'clear',
] as const;
const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Colours are #RRGGBB');
const tillButtonSchema = z.object({
  /** One of the app's built-in icons. */
  icon: z.string().regex(/^[a-z]{2,20}$/).optional(),
  /** An uploaded picture (PNG, JPEG or WEBP) shown instead of the drawing. */
  image: z.string().regex(/^[a-f0-9]{32}\.(png|jpg|webp)$/).optional(),
  label: z.string().trim().max(24).optional(),
  bg: hex.optional(),
  text: hex.optional(),
}).strict();
const tillButtonsSchema = z.record(z.enum(TILL_BUTTON_KEYS), tillButtonSchema);

router.get('/settings/till-buttons', requirePermission('settings.manage'), async (req, res) => {
  res.json({ data: req.tenant!.settings?.tillButtons ?? {}, keys: TILL_BUTTON_KEYS });
});

router.put('/settings/till-buttons', requirePermission('settings.manage'), async (req, res) => {
  const body = parse(z.object({ buttons: tillButtonsSchema }), req.body);
  // Empty entries mean "as it comes": they are not stored.
  const buttons = Object.fromEntries(Object.entries(body.buttons).map(([k, v]) => [k, Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined && x !== ''))]).filter(([, v]) => Object.keys(v as object).length));
  await runAsPlatform(() => Tenant.updateOne({ _id: req.tenant!._id }, { $set: { 'settings.tillButtons': buttons } }));
  await audit(req, { action: 'settings.till_buttons_updated', entity: 'Tenant', entityId: req.tenant!._id, details: { buttons: Object.keys(buttons) } });
  res.json({ data: buttons });
});

/** Enable or hide modules. Disabling never deletes data. */
router.put('/settings/modules', requirePermission('settings.manage'), async (req, res) => {
  const body = parse(z.object({ enabled: z.array(z.enum(MODULES)).default([]), disabled: z.array(z.enum(MODULES)).default([]) }), req.body);
  if (!req.auth!.roles.includes('tenant_owner') && !req.auth!.roles.includes('business_admin')) throw forbidden('Only owners and administrators can change modules');
  const disabled = body.disabled.filter((m) => m !== 'pos' && m !== 'inventory' && !body.enabled.includes(m));
  const t = await runAsPlatform(() => Tenant.findByIdAndUpdate(req.tenant!._id, { $set: { enabledModules: body.enabled, disabledModules: disabled } }, { new: true }));
  await audit(req, { action: 'settings.modules_changed', entity: 'Tenant', entityId: req.tenant!._id, details: { enabled: body.enabled, disabled } });
  res.json({ data: capabilitiesFor(t!) });
});

// ---------- users ----------
const userSchema = z.object({
  name: z.string().trim().min(2).max(120),
  email: z.string().trim().toLowerCase().email(),
  username: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9._-]{2,29}$/, 'Username: 3-30 letters, digits, dots, dashes or underscores').or(z.literal('')).optional(),
  phone: z.string().max(30).optional(),
  roles: z.array(z.enum(TENANT_ROLES as [string, ...string[]]).or(z.string().regex(/^custom:[a-z0-9-]{2,40}$/))).min(1).max(10),
  extraPermissions: z.array(z.enum(PERMISSIONS)).max(PERMISSIONS.length).default([]),
  deniedPermissions: z.array(z.enum(PERMISSIONS)).max(PERMISSIONS.length).default([]),
  branchIds: z.array(objectId).default([]),
  commissionRateBp: z.number().int().min(0).max(5000).default(0),
  jobTitle: z.string().trim().max(80).optional(),
  photoFileId: z.string().regex(/^[a-f0-9]{32}\.(png|jpg|webp)$/).or(z.literal('')).optional(),
  employeeNo: z.string().max(30).optional(),
});

async function assertUsernameFree(username: string | undefined, self: unknown) {
  if (!username) return;
  if (await User.exists({ username, _id: { $ne: self } })) throw new AppError(409, 'USERNAME_TAKEN', `The username "${username}" is already used`);
}

function present(u: any) {
  const { passwordHash: _p, pinHash, pinLookupHash: _pl, twoFactor, card, ...rest } = u;
  const cardInfo = card?.codeHash && !card.revokedAt ? { last4: card.last4, issuedAt: card.issuedAt } : null;
  return { ...rest, hasPin: Boolean(pinHash), twoFactorEnabled: Boolean(twoFactor?.enabled), card: cardInfo };
}

router.get('/settings/users', requirePermission('users.manage'), async (_req, res) => {
  res.json({ data: (await User.find({}).sort({ name: 1 }).lean()).map(present) });
});

router.post('/settings/users', requirePermission('users.manage'), async (req, res) => {
  const body = parse(userSchema.extend({ password: passwordSchema, pin: z.string().regex(/^\d{4,8}$/).optional() }), req.body);
  await checkUserAccessChange(req, null, { roles: body.roles, extraPermissions: body.extraPermissions, deniedPermissions: body.deniedPermissions, branchIds: body.branchIds.map(String) });
  await assertUsernameFree(body.username, null);
  const lookupHash = body.pin ? pinLookupHash(String(req.tenant!._id), body.pin) : undefined;
  if (lookupHash && await User.exists({ pinLookupHash: lookupHash })) throw badRequest('That PIN is already assigned to another staff member. Choose a unique PIN for PIN-only sign-in.');
  let u;
  try {
    u = await User.create({ ...body, username: body.username || undefined, employeeNo: body.employeeNo || (await nextEmployeeNo()), passwordHash: await hashPassword(body.password), pinHash: body.pin ? await hashPassword(body.pin) : undefined, pinLookupHash: lookupHash });
  } catch (err: any) {
    if (err?.code === 11000 && err?.keyPattern?.pinLookupHash) throw badRequest('That PIN is already assigned to another staff member. Choose a unique PIN for PIN-only sign-in.');
    throw err;
  }
  await audit(req, { action: 'user.created', entity: 'User', entityId: u._id, details: { roles: body.roles, extraPermissions: body.extraPermissions, deniedPermissions: body.deniedPermissions, branchIds: body.branchIds } });
  res.status(201).json({ data: present(u.toObject()) });
});

router.patch('/settings/users/:id', requirePermission('users.manage'), async (req, res) => {
  const id = idParam(req.params.id);
  // .partial() keeps defaults out, so fields not sent stay as they are.
  const body = parse(userSchema.extend({ extraPermissions: z.array(z.enum(PERMISSIONS)).max(PERMISSIONS.length), deniedPermissions: z.array(z.enum(PERMISSIONS)).max(PERMISSIONS.length), branchIds: z.array(objectId) }).partial().extend({ status: z.enum(['active', 'disabled']).optional(), password: passwordSchema.optional(), pin: z.string().regex(/^\d{4,8}$/).or(z.literal('')).optional() }), req.body);
  const target = await User.findById(id);
  if (!target) throw notFound('User');
  // Any change to an account (even a password reset) needs authority over that account.
  await checkUserAccessChange(req, target.toObject() as any, {
    roles: body.roles ?? (target.roles as string[]), extraPermissions: body.extraPermissions ?? target.extraPermissions ?? [], deniedPermissions: body.deniedPermissions ?? target.deniedPermissions ?? [],
    branchIds: (body.branchIds ?? target.branchIds ?? []).map(String), status: body.status,
  });
  const { password, pin, username, ...rest } = body;
  Object.assign(target, rest);
  if (username !== undefined) {
    await assertUsernameFree(username, target._id);
    target.username = username || undefined;
  }
  if (password) target.passwordHash = await hashPassword(password);
  // Managers set or clear a till PIN; keyed lookup allows PIN-only sign-in without retaining plaintext.
  if (pin !== undefined) {
    const lookupHash = pin ? pinLookupHash(String(req.tenant!._id), pin) : undefined;
    if (lookupHash && await User.exists({ _id: { $ne: target._id }, pinLookupHash: lookupHash })) throw badRequest('That PIN is already assigned to another staff member. Choose a unique PIN for PIN-only sign-in.');
    target.pinHash = pin ? await hashPassword(pin) : undefined;
    target.pinLookupHash = lookupHash;
  }
  try { await target.save(); }
  catch (err: any) {
    if (err?.code === 11000 && err?.keyPattern?.pinLookupHash) throw badRequest('That PIN is already assigned to another staff member. Choose a unique PIN for PIN-only sign-in.');
    throw err;
  }
  if (body.status === 'disabled' || password) await revokeAllSessions(target._id);
  await audit(req, { action: 'user.updated', entity: 'User', entityId: id, details: { fields: Object.keys(body).filter((k) => k !== 'password' && k !== 'pin'), roles: body.roles, extraPermissions: body.extraPermissions, deniedPermissions: body.deniedPermissions, branchIds: body.branchIds, status: body.status, passwordReset: Boolean(password), pinChanged: pin !== undefined } });
  res.json({ data: present(target.toObject()) });
});

// ---------- branches, warehouses, tills ----------
router.get('/settings/locations', signedIn('needed to choose a till or warehouse'), async (_req, res) => {
  // Every signed-in user sees branch and warehouse names (stock transfers name the other side);
  // tills are branch-scoped, so restricted users only get their own branches' tills.
  // Deleted branches, stores and tills are kept for history but no longer listed.
  const live = { deletedAt: { $exists: false } };
  const [branches, warehouses, tills] = await Promise.all([Branch.find(live).lean(), Warehouse.find(live).lean(), Till.find(live).lean()]);
  res.json({ data: { branches, warehouses, tills } });
});

router.post('/settings/branches', requirePermission('branches.manage'), async (req, res) => {
  const body = parse(z.object({ name: z.string().trim().min(2).max(80), code: z.string().trim().min(1).max(10).regex(/^[A-Za-z0-9]+$/), address: z.string().max(200).optional(), phone: z.string().max(30).optional() }), req.body);
  if ((await Branch.countDocuments({})) >= 1 && !req.capabilities!.modules.includes('multiBranch')) throw new AppError(403, 'MODULE_DISABLED', 'Enable the multi-branch module to add branches');
  const b = await Branch.create(body);
  const w = await Warehouse.create({ branchId: b._id, name: `${b.name} store`, code: b.code, isDefault: true });
  await audit(req, { action: 'branch.created', entity: 'Branch', entityId: b._id });
  res.status(201).json({ data: { branch: b, warehouse: w } });
});

router.patch('/settings/branches/:id', requirePermission('branches.manage'), async (req, res) => {
  const body = parse(z.object({ name: z.string().trim().min(2).max(80), address: z.string().max(200), phone: z.string().max(30), active: z.boolean() }).partial(), req.body);
  const b = await Branch.findOneAndUpdate({ _id: idParam(req.params.id) }, { $set: body }, { new: true });
  if (!b) throw notFound('Branch');
  res.json({ data: b });
});

router.post('/settings/warehouses', requirePermission('branches.manage'), async (req, res) => {
  const body = parse(z.object({ branchId: objectId, name: z.string().trim().min(2).max(80), code: z.string().trim().min(1).max(10).regex(/^[A-Za-z0-9]+$/) }), req.body);
  if (!(await Branch.exists({ _id: body.branchId }))) throw notFound('Branch');
  const w = await Warehouse.create(body);
  await audit(req, { action: 'warehouse.created', entity: 'Warehouse', entityId: w._id });
  res.status(201).json({ data: w });
});

router.post('/settings/tills', requirePermission('branches.manage'), async (req, res) => {
  const body = parse(z.object({ branchId: objectId, warehouseId: objectId, name: z.string().trim().min(1).max(40), code: z.string().trim().min(1).max(10).regex(/^[A-Za-z0-9]+$/) }), req.body);
  const w = await Warehouse.findOne({ _id: body.warehouseId, branchId: body.branchId });
  if (!w) throw badRequest('Warehouse must belong to the branch');
  if ((await Till.countDocuments({ branchId: body.branchId, active: true })) >= 1 && !req.capabilities!.modules.includes('multiTill')) throw new AppError(403, 'MODULE_DISABLED', 'Enable the multiple tills module to add tills');
  const t = await Till.create(body);
  await audit(req, { action: 'till.created', entity: 'Till', entityId: t._id });
  res.status(201).json({ data: t });
});

router.patch('/settings/tills/:id', requirePermission('branches.manage'), async (req, res) => {
  const body = parse(z.object({ name: z.string().trim().min(1).max(40), active: z.boolean(), warehouseId: objectId, receiptPrinterId: objectId.nullable() }).partial(), req.body);
  if (body.active === false && (await Shift.exists({ tillId: idParam(req.params.id), status: 'open' }))) throw badRequest('Close the open shift before deactivating this till');
  const t = await Till.findOneAndUpdate({ _id: idParam(req.params.id) }, { $set: body }, { new: true });
  if (!t) throw notFound('Till');
  res.json({ data: t });
});

// ---------- integrations (secrets never returned) ----------
const g03VatGroupSchema = z.object({
  A: z.enum(['A', 'B', 'C', 'D', 'E']).or(z.literal('')).optional(),
  B: z.enum(['A', 'B', 'C', 'D', 'E']).or(z.literal('')).optional(),
  C: z.enum(['A', 'B', 'C', 'D', 'E']).or(z.literal('')).optional(),
  D: z.enum(['A', 'B', 'C', 'D', 'E']).or(z.literal('')).optional(),
  E: z.enum(['A', 'B', 'C', 'D', 'E']).or(z.literal('')).optional(),
}).strict();
const g03VatRatesSchema = z.object({
  A: z.number().finite().min(0).max(100),
  B: z.number().finite().min(0).max(100),
  C: z.number().finite().min(0).max(100),
  D: z.number().finite().min(0).max(100),
  E: z.number().finite().min(0).max(100),
}).strict();
const integrationSettingValueSchema = z.union([
  z.string().max(300),
  z.number().finite(),
  z.boolean(),
  z.array(z.string().max(120)).max(30),
  g03VatGroupSchema,
  g03VatRatesSchema,
]);
const integrationSchema = z.object({
  kind: z.enum(['mpesa', 'payment', 'tims', 'etims', 'sms', 'email', 'whatsapp']),
  provider: z.string().min(2).max(40),
  name: z.string().trim().min(2).max(80),
  enabled: z.boolean().default(true),
  isDefault: z.boolean().default(false),
  environment: z.enum(['sandbox', 'production']).default('sandbox'),
  branchIds: z.array(objectId).default([]),
  tillIds: z.array(objectId).max(200).default([]),
  settings: z.record(z.string(), integrationSettingValueSchema).default({}),
  secrets: z.record(z.string(), z.string().max(4000)).optional(),
});

const PROVIDERS: Record<string, string[]> = {
  mpesa: ['daraja', 'mock'],
  payment: PAYMENT_PROVIDERS.filter((p) => PAYMENT_PROVIDER_INFO[p].availability === 'available'),
  tims: ['etr'],
  etims: ['oscu', 'vscu', 'digitax', 'mock'],
  sms: ['talksasa', 'africastalking', 'console'],
  email: ['smtp', 'console'],
  whatsapp: ['meta_cloud'],
};

const isSimulator = (c: { provider: string }) => c.provider === 'mock' || c.provider === 'simulator';

function assertWhatsAppSettings(settings: Record<string, any>, secrets: Record<string, any>) {
  if (!/^\d{5,30}$/.test(String(settings.phoneNumberId ?? ''))) throw badRequest('WhatsApp: enter the numeric Meta phone number ID.');
  if (settings.businessAccountId && !/^\d{5,30}$/.test(String(settings.businessAccountId))) throw badRequest('WhatsApp: business account ID must be numeric.');
  if (settings.graphApiVersion && !/^v\d+\.\d+$/.test(String(settings.graphApiVersion))) throw badRequest('WhatsApp: Graph API version must look like v27.0.');
  if (!String(secrets.accessToken ?? '').trim()) throw badRequest('WhatsApp: enter the Meta Cloud API access token.');
}

/** An ETR device is reached on the Afey POS computer: the online head office cannot reach one in a shop. */
function assertEtrSettings(st: Record<string, unknown>, secrets: Record<string, unknown> = {}) {
  const how = String(st.connection ?? 'http');
  if (!['http', 'folder', 'tremol', 'tremol_g03', 'simulator'].includes(how)) throw badRequest('ETR device: choose how Afey POS reaches its program');
  const profile = String(st.protocol ?? 'generic');
  if (!['generic', 'imaster_v2'].includes(profile)) throw badRequest('ETR device: choose a supported HTTP protocol profile');
  if (profile === 'imaster_v2' && how !== 'http') throw badRequest('iMaster ETR V2 uses its local HTTP print server');
  if (how !== 'simulator' && env().DEPLOYMENT_MODE === 'hq') throw badRequest('ETR device: it is plugged into the shop computer, so set it up on that computer (the branch server), not on the online head office');
  if (how === 'http' && !/^https?:\/\/(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|localhost)/.test(String(st.url ?? ''))) throw badRequest('ETR device: enter the address of its program on this computer, e.g. http://127.0.0.1:4444');
  if (profile === 'imaster_v2' && !String(st.invoicePath ?? '').trim()) throw badRequest('iMaster ETR V2: enter the invoice endpoint path confirmed for your iMaster Print Server installation');
  if (['tremol', 'tremol_g03'].includes(how) && st.url && !/^https?:\/\/(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|localhost)/.test(String(st.url))) throw badRequest('Tremol: the ZFP Lab Server address must be on this computer or the shop network, e.g. http://127.0.0.1:4444');
  if (how === 'tremol' && !String(secrets.operatorPass ?? '').trim()) throw badRequest('Tremol ETR: enter the operator password required by this legacy adapter');
  if (how === 'tremol_g03') {
    const link = String(st.deviceLink ?? '');
    if (!['serial', 'tcp'].includes(link)) throw badRequest('ETR Connect: choose USB/serial or TCP/IP for the G03 device');
    if (link === 'serial') {
      if (!/^(?:COM\d{1,3}|\/dev\/tty(?:USB|ACM)\d+)$/i.test(String(st.comPort ?? '').trim())) throw badRequest('ETR Connect: enter the G03 serial port (for example COM3 or /dev/ttyUSB0)');
      if (![4800, 9600, 19200, 38400, 57600, 115200, 230400].includes(Number(st.baudRate ?? 115200))) throw badRequest('ETR Connect: choose a supported serial baud rate');
    } else {
      const ip = String(st.deviceIp ?? '').trim();
      const octets = ip.split('.').map(Number);
      const validIp = octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
      const privateIp = validIp && (octets[0] === 10 || octets[0] === 192 && octets[1] === 168 || octets[0] === 172 && octets[1]! >= 16 && octets[1]! <= 31);
      if (!privateIp) throw badRequest('ETR Connect: enter the G03 private LAN IPv4 address');
      const port = Number(st.devicePort ?? 8000);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw badRequest('ETR Connect: enter the G03 TCP port');
      if (!String(secrets.devicePassword ?? '').trim()) throw badRequest('ETR Connect: enter the G03 TCP password; it is stored encrypted');
    }
  }
  if (st.keepPortOpen !== undefined && typeof st.keepPortOpen !== 'boolean') throw badRequest('ETR device: Keep port open must be on or off');
  if (how === 'tremol') for (const code of ['A', 'B', 'C', 'D', 'E']) if (st[`vatClass${code}`] != null && st[`vatClass${code}`] !== '' && !/^[1-5]$/.test(String(st[`vatClass${code}`]))) throw badRequest(`Tremol VAT class for KRA tax code ${code} must be 1 to 5`);
  if (how === 'folder' && (!st.inbox || !st.outbox)) throw badRequest('ETR device: enter the inbox and outbox folders of its program');
}

function assertTimsG03Settings(settings: Record<string, unknown>, secrets: Record<string, unknown>) {
  if (!['G03_TYPE_B', 'G03_TYPE_C'].includes(String(settings.deviceType ?? ''))) throw badRequest('Tremol TIMS: choose G03 Type B (retail POS) or G03 Type C (ERP/back-office).');
  if (typeof settings.kraApproved !== 'boolean') throw badRequest('Tremol TIMS: set the KRA approval flag explicitly to true or false.');
  if (!String(settings.cuSerial ?? '').trim()) throw badRequest('Tremol TIMS: enter the CU serial number shown on the G03.');
  assertEtrSettings(settings, secrets);
}

/** Checks a payment gateway config has every required field (secrets may already be stored). */
function assertGatewayFields(provider: string, settings: Record<string, unknown>, secrets: Record<string, unknown>) {
  const info = PAYMENT_PROVIDER_INFO[provider as PaymentProviderKey];
  const missing = info.fields.filter((f) => f.required && !(f.secret ? secrets[f.key] : settings[f.key])).map((f) => f.label);
  if (missing.length) throw badRequest(`${info.label}: missing ${missing.join(', ')}`);
}

/** A config limited to some tills also lists their branches, so each branch server receives it by sync. */
async function scopeToTills(body: { tillIds?: unknown[]; branchIds?: unknown[] }) {
  if (!body.tillIds?.length) return;
  const tills = await Till.find({ _id: { $in: body.tillIds } }, { branchId: 1 }).lean();
  if (tills.length !== new Set(body.tillIds.map(String)).size) throw badRequest('Choose existing tills');
  body.branchIds = [...new Set(tills.map((t) => String(t.branchId)))].map((id) => new Types.ObjectId(id));
}

async function assertUniqueEtimsDevice(input: { id?: Types.ObjectId; enabled: boolean; environment: string; settings: Record<string, any> }) {
  const serial = String(input.settings.dvcSrlNo ?? '').trim().toUpperCase();
  if (!input.enabled || !serial) return;
  const configs = await IntegrationConfig.find({ kind: 'etims', enabled: true, provider: { $in: ['oscu', 'vscu'] }, ...(input.id ? { _id: { $ne: input.id } } : {}) }, { provider: 1, environment: 1, settings: 1, name: 1 }).lean();
  const duplicate = configs.find((cfg) =>
    String(cfg.environment) === String(input.environment) &&
    String(cfg.settings?.tin ?? '').toUpperCase() === String(input.settings.tin ?? '').toUpperCase() &&
    String(cfg.settings?.bhfId ?? '') === String(input.settings.bhfId ?? '') &&
    String(cfg.settings?.dvcSrlNo ?? '').trim().toUpperCase() === serial,
  );
  if (duplicate) {
    throw new AppError(409, 'ETIMS_DEVICE_ALREADY_CONFIGURED', `${duplicate.name} already uses this KRA device serial, PIN, branch and environment. Share that integration across tills, or disable it before creating a replacement.`);
  }
}

async function assertUniqueTimsControlUnit(input: { id?: Types.ObjectId; enabled: boolean; environment: string; settings: Record<string, any> }) {
  const serial = String(input.settings.cuSerial ?? '').trim().toUpperCase();
  if (!input.enabled || !serial) return;
  const configs = await IntegrationConfig.find({ kind: { $in: ['tims', 'etims'] }, provider: 'etr', enabled: true, ...(input.id ? { _id: { $ne: input.id } } : {}) }, { environment: 1, settings: 1, name: 1 }).lean();
  const duplicate = configs.find((cfg) => String(cfg.environment) === input.environment && String(cfg.settings?.tin ?? '').trim().toUpperCase() === String(input.settings.tin ?? '').trim().toUpperCase() && String(cfg.settings?.bhfId ?? '') === String(input.settings.bhfId ?? '') && String(cfg.settings?.cuSerial ?? '').trim().toUpperCase() === serial);
  if (duplicate) throw new AppError(409, 'TIMS_DEVICE_ALREADY_CONFIGURED', `${duplicate.name} already uses this control unit, PIN, branch and environment. Reuse the existing integration rather than starting a second invoice sequence.`);
}

async function assertNoOpenEtimsDocuments(configId: Types.ObjectId) {
  const [sales, returns] = await Promise.all([
    Sale.countDocuments({ 'etims.configId': configId, 'etims.status': { $in: FISCAL_OPEN } }),
    SaleReturn.countDocuments({ 'etims.configId': configId, 'etims.status': { $in: FISCAL_OPEN } }),
  ]);
  if (sales + returns) {
    throw new AppError(409, 'ETIMS_DOCUMENTS_PENDING', 'Resolve or reconcile invoices assigned to this eTIMS device before disabling or replacing it.');
  }
}

async function assertNoOpenTimsDocuments(configId: Types.ObjectId) {
  const [sales, returns] = await Promise.all([
    Sale.countDocuments({ 'tims.configId': configId, 'tims.status': { $in: FISCAL_OPEN } }),
    SaleReturn.countDocuments({ 'tims.configId': configId, 'tims.status': { $in: FISCAL_OPEN } }),
  ]);
  if (sales + returns) throw new AppError(409, 'TIMS_DOCUMENTS_PENDING', 'Resolve or reconcile invoices assigned to this TIMS control unit before disabling or replacing it.');
}

router.get('/settings/integrations', requirePermission('integrations.manage'), requireIntegrationPin, async (req, res) => {
  const rows = await IntegrationConfig.find({}).sort({ kind: 1, createdAt: 1 });
  const t = await runAsPlatform(() => Tenant.findById(req.tenant!._id).lean());
  res.json({
    data: rows.map((c) => ({ ...presentConfig(c), ...(c.kind === 'payment' ? { webhookUrl: gatewayCallbackUrl(t!._id, t!.callbackToken, c._id) } : {}) })),
    providers: PROVIDERS,
    callbackUrls: callbackUrls(t!._id, t!.callbackToken),
  });
});

router.post('/settings/integrations', requirePermission('integrations.manage'), requireIntegrationPin, async (req, res) => {
  const body = parse(integrationSchema, req.body);
  // Device readback is written only by the fiscal handshake endpoint, never by a settings form.
  delete body.settings.lastDeviceVatRates;
  // G03 class selection is driven by each product's own VAT percentage, not a saved KRA mapping.
  if (body.kind === 'tims') delete body.settings.g03VatGroupByTaxCode;
  if (!PROVIDERS[body.kind].includes(body.provider)) throw badRequest(`Unknown ${body.kind} provider`);
  if (isSimulator(body) && body.environment === 'production') throw badRequest('The simulator cannot be used in production mode');
  if (body.kind === 'payment') assertGatewayFields(body.provider, body.settings, body.secrets ?? {});
  if (body.kind === 'etims') {
    if (body.provider === 'mock') {
      // The KRA simulator is local-only and should not collect or retain a real taxpayer PIN.
      body.settings = {};
      body.secrets = undefined;
    } else {
      const tin = String(body.settings.tin ?? '').trim().toUpperCase();
      if (!/^(?:A|P)\d{9}[A-Z]$/.test(tin)) throw badRequest('eTIMS: enter an 11-character KRA PIN (A for an individual or P for a business, followed by 9 digits and a final letter).');
      if (body.provider !== 'digitax' && !/^\d{2}$/.test(String(body.settings.bhfId ?? ''))) throw badRequest('eTIMS: branch id is two digits, "00" for head office');
      if (body.provider === 'digitax' && !String(body.secrets?.apiKey ?? '').trim()) throw badRequest('DigiTax: enter the X-API-Key from the matching Test or LIVE business account');
      if (body.provider === 'vscu') {
        if (!body.settings.baseUrl) throw badRequest('eTIMS: enter the VSCU address on your network');
        try { assertVscuAddress(String(body.settings.baseUrl)); }
        catch (err: any) { throw badRequest(`eTIMS: ${String(err?.message ?? err)}`); }
      }
      body.settings.tin = tin;
      if (body.provider === 'etr') assertEtrSettings(body.settings, body.secrets ?? {});
      if (['oscu', 'vscu'].includes(body.provider)) await assertUniqueEtimsDevice({ enabled: body.enabled, environment: body.environment, settings: body.settings });
    }
  }
  if (body.kind === 'tims') {
    if (body.provider !== 'etr') throw badRequest('TIMS requires a documented control-unit adapter');
    const tin = String(body.settings.tin ?? '').trim().toUpperCase();
    if (!/^(?:A|P)\d{9}[A-Z]$/.test(tin)) throw badRequest('TIMS: enter the 11-character KRA PIN registered to the control unit.');
    if (!String(body.settings.cuSerial ?? '').trim()) throw badRequest('TIMS: enter the control-unit serial number.');
    if (body.settings.connection === 'tremol_g03') assertTimsG03Settings(body.settings, body.secrets ?? {});
    else {
      assertEtrSettings(body.settings, body.secrets ?? {});
      if (String(body.settings.connection) === 'tremol') throw badRequest('Use the Tremol G03 TIMS connection profile with its KRA approval flag and CU serial.');
    }
    if (body.settings.connection === 'simulator') throw badRequest('TIMS cannot be simulated as a KRA-signed receipt. Configure a real control unit after its approved vendor adapter is available.');
    if (body.settings.vendorDocumentationVerified === true) throw badRequest('A documentation checkbox cannot enable an undocumented TIMS transport. The approved vendor adapter must be installed first.');
    body.settings.tin = tin;
    await assertUniqueTimsControlUnit({ enabled: body.enabled, environment: body.environment, settings: body.settings });
  }
  if (body.kind === 'whatsapp') assertWhatsAppSettings(body.settings, body.secrets ?? {});
  await scopeToTills(body);
  const { secrets, ...rest } = body;
  const cfg = new IntegrationConfig(rest);
  if (secrets) cfg.secretsEnc = sealSecrets(cfg._id, secrets);
  await cfg.save();
  if (cfg.kind === 'etims' && cfg.enabled) await sweepFiscalQueue();
  if (cfg.kind === 'tims' && cfg.enabled) await sweepTimsQueue();
  await audit(req, { action: 'integration.created', entity: 'IntegrationConfig', entityId: cfg._id, details: { kind: body.kind, provider: body.provider, secretKeys: Object.keys(secrets ?? {}) } });
  res.status(201).json({ data: presentConfig(cfg) });
});

router.patch('/settings/integrations/:id', requirePermission('integrations.manage'), requireIntegrationPin, async (req, res) => {
  const body = parse(integrationSchema.partial().omit({ kind: true }), req.body);
  // Preserve the server's last verified CU readback when the form submits its full settings object.
  if (body.settings) delete body.settings.lastDeviceVatRates;
  const cfg = await IntegrationConfig.findById(idParam(req.params.id));
  if (!cfg) throw notFound('Integration');
  const wasEnabled = cfg.enabled;
  await scopeToTills(body);
  const { secrets, ...rest } = body;
  if (rest.provider && !PROVIDERS[cfg.kind].includes(rest.provider)) throw badRequest(`Unknown ${cfg.kind} provider`);
  const nextSettings = rest.settings ? { ...(cfg.settings ?? {}), ...rest.settings } : undefined;
  if (cfg.kind === 'tims' && nextSettings) delete nextSettings.g03VatGroupByTaxCode;
  if (cfg.kind === 'whatsapp') assertWhatsAppSettings(nextSettings ?? cfg.settings ?? {}, { ...openSecrets(cfg), ...(secrets ?? {}) });
  if (cfg.kind === 'etims' && cfg.settings?.initializedAt) {
    const nextProvider = rest.provider ?? cfg.provider;
    const nextEnvironment = rest.environment ?? cfg.environment;
    const identityChanged = nextProvider !== cfg.provider || nextEnvironment !== cfg.environment ||
      (nextSettings && ['tin', 'bhfId', 'dvcSrlNo', 'baseUrl'].some((key) => String(nextSettings[key] ?? '') !== String(cfg.settings?.[key] ?? '')));
    if (identityChanged) {
      throw new AppError(409, 'ETIMS_DEVICE_IDENTITY_LOCKED', 'This initialized eTIMS device has an invoice sequence. Add a separate integration for a different PIN, branch, environment, serial number or VSCU address.');
    }
  }
  if (cfg.kind === 'tims' || cfg.provider === 'etr') {
    const settings = nextSettings ?? cfg.settings ?? {};
    const provider = rest.provider ?? cfg.provider;
    const environment = rest.environment ?? cfg.environment;
    if (provider !== 'etr') throw badRequest('TIMS requires a manufacturer-supported control-unit adapter.');
    const tin = String(settings.tin ?? '').trim().toUpperCase();
    if (!/^(?:A|P)\d{9}[A-Z]$/.test(tin)) throw badRequest('TIMS: enter the 11-character KRA PIN registered to the control unit.');
    if (!String(settings.cuSerial ?? '').trim()) throw badRequest('TIMS: enter the control-unit serial number.');
    const mergedSecrets = { ...openSecrets(cfg), ...(secrets ?? {}) };
    if (settings.connection === 'tremol_g03') {
      if (cfg.kind !== 'tims') throw badRequest('Configure the Kenya G03 as a TIMS integration; a generic eTIMS ETR cannot use this signing adapter.');
      assertTimsG03Settings(settings, mergedSecrets);
    } else {
      assertEtrSettings(settings, mergedSecrets);
      if (String(settings.connection) === 'tremol') throw badRequest('Use the Tremol G03 TIMS connection profile with its KRA approval flag and CU serial.');
    }
    if (settings.connection === 'simulator') throw badRequest('TIMS cannot be simulated as a KRA-signed receipt. Configure a real control unit after its approved vendor adapter is available.');
    if (settings.vendorDocumentationVerified === true) throw badRequest('A documentation checkbox cannot enable an undocumented TIMS transport. The approved vendor adapter must be installed first.');
    if (cfg.kind === 'tims' && cfg.settings?.kraApproved === true && settings.kraApproved === false) await assertNoOpenTimsDocuments(cfg._id);
    await assertUniqueTimsControlUnit({ id: cfg._id, enabled: rest.enabled ?? cfg.enabled, environment, settings });
    const identityChanged = rest.environment !== undefined && rest.environment !== cfg.environment || nextSettings && ['tin', 'cuSerial', 'manufacturer', 'model', 'connection', 'url', 'inbox', 'outbox'].some((key) => String(nextSettings[key] ?? '') !== String(cfg.settings?.[key] ?? ''));
    if (identityChanged && (await Sale.exists({ 'tims.configId': cfg._id }) || await SaleReturn.exists({ 'tims.configId': cfg._id }))) {
      throw new AppError(409, 'TIMS_DEVICE_IDENTITY_LOCKED', 'This TIMS control unit already owns fiscal documents. Create a new integration for a different device or identity.');
    }
  }
  Object.assign(cfg, { ...rest, ...(nextSettings ? { settings: nextSettings } : {}) });
  if (cfg.kind === 'etims' && cfg.provider === 'mock') {
    const settings = cfg.settings ?? {};
    cfg.settings = Object.fromEntries(['sdcId', 'mrcNo', 'registeredName', 'branchName', 'initializedAt'].flatMap((key) => settings[key] ? [[key, settings[key]]] : []));
    cfg.markModified('settings');
    cfg.secretsEnc = undefined;
  }
  if (isSimulator(cfg) && cfg.environment === 'production') throw badRequest('The simulator cannot be used in production mode');
  if (cfg.kind === 'etims' && cfg.provider === 'vscu') {
    try { assertVscuAddress(String(cfg.settings?.baseUrl ?? '')); }
    catch (err: any) { throw badRequest(`eTIMS: ${String(err?.message ?? err)}`); }
  }
  if (cfg.kind === 'etims' && cfg.enabled && ['oscu', 'vscu'].includes(cfg.provider)) {
    await assertUniqueEtimsDevice({ id: cfg._id, enabled: true, environment: cfg.environment, settings: cfg.settings ?? {} });
  }
  if (secrets && !(cfg.kind === 'etims' && cfg.provider === 'mock')) {
    cfg.secretsEnc = sealSecrets(cfg._id, { ...openSecrets(cfg), ...Object.fromEntries(Object.entries(secrets).filter(([, v]) => v !== '')) });
  }
  if (cfg.kind === 'payment') assertGatewayFields(cfg.provider, cfg.settings ?? {}, openSecrets(cfg));
  if (cfg.kind === 'etims' && cfg.provider === 'etr') assertEtrSettings(cfg.settings ?? {}, openSecrets(cfg));
  if (cfg.kind === 'tims') assertEtrSettings(cfg.settings ?? {}, openSecrets(cfg));
  cfg.markModified('settings');
  await cfg.save();
  if (wasEnabled && !cfg.enabled) {
    if (cfg.kind === 'etims') await pauseFiscalQueue(cfg._id);
    if (cfg.kind === 'tims') await pauseTimsQueue(cfg._id);
  }
  if (cfg.kind === 'etims' && cfg.enabled) {
    await sweepFiscalQueue();
    await hurryFiscalQueue(cfg._id);
  }
  if (cfg.kind === 'tims' && cfg.enabled) {
    await sweepTimsQueue();
    await hurryTimsQueue(cfg._id);
  }
  await audit(req, { action: 'integration.updated', entity: 'IntegrationConfig', entityId: cfg._id, details: { fields: Object.keys(rest), secretKeys: Object.keys(secrets ?? {}) } });
  res.json({ data: presentConfig(cfg) });
});

/**
 * Turns an integration off (the default), or removes it for good with ?remove=true. Removing takes its stored
 * keys with it and is only for owners and administrators; payments already taken keep working, as each one
 * remembers what it was paid into.
 */
router.delete('/settings/integrations/:id', requirePermission('integrations.manage'), requireIntegrationPin, async (req, res) => {
  const id = idParam(req.params.id);
  if (req.query.remove === 'true') {
    if (!req.auth!.roles.includes('tenant_owner') && !req.auth!.roles.includes('business_admin')) throw forbidden('Only owners and administrators can remove an integration');
    const r = await IntegrationConfig.findById(id);
    if (!r) throw notFound('Integration');
    if (r.kind === 'etims') await assertNoOpenEtimsDocuments(r._id);
    if (r.kind === 'tims') await assertNoOpenTimsDocuments(r._id);
    // M-Pesa with money still coming in: turn it off instead, so late payments are still recognised.
    if (r.kind === 'mpesa') {
      const waiting = await PaymentIntent.countDocuments({ configId: r._id, status: 'pending' });
      if (waiting) throw unprocessable(`${r.name} has ${waiting} payment${waiting === 1 ? '' : 's'} still waiting. Finish or cancel them first, or just disable it.`, 'INTEGRATION_IN_USE');
    }
    await IntegrationConfig.deleteOne({ _id: r._id });
    await audit(req, { action: 'integration.removed', entity: 'IntegrationConfig', entityId: r._id, details: { kind: r.kind, provider: r.provider, name: r.name } });
    res.json({ data: { id: r._id, removed: true } });
    return;
  }
  const current = await IntegrationConfig.findById(id);
  if (!current) throw notFound('Integration');
  const r = await IntegrationConfig.findOneAndUpdate({ _id: id }, { $set: { enabled: false } }, { new: true });
  if (!r) throw notFound('Integration');
  if (r.kind === 'etims') await pauseFiscalQueue(r._id);
  if (r.kind === 'tims') await pauseTimsQueue(r._id);
  await audit(req, { action: 'integration.disabled', entity: 'IntegrationConfig', entityId: r._id });
  res.json({ data: presentConfig(r) });
});

/** Test connection: verifies credentials (and optionally sends a test message). */
router.post('/settings/integrations/:id/test', requirePermission('integrations.manage'), requireIntegrationPin, async (req, res) => {
  const body = parse(z.object({ to: z.string().max(120).optional() }), req.body ?? {});
  const cfg = await IntegrationConfig.findById(idParam(req.params.id));
  if (!cfg) throw notFound('Integration');
  if (cfg.kind === 'tims') {
    const adapter = new EtrProgramTimsAdapter(cfg);
    if (!adapter.getCapabilities().submitInvoice) {
      const message = 'Tremol G03 handshake skipped: the integration is disabled, not fully configured, or its KRA approval flag is false. No device request was sent.';
      cfg.lastTest = { at: new Date(), ok: false, message } as any;
      await cfg.save();
      await logFiscal({ cfg, system: 'tims', operation: 'test', outcome: 'blocked_not_approved', ok: false, error: message, userId: req.auth!.userId });
      res.json({ data: { ok: false, message, contacted: false } });
      return;
    }
    let health: Awaited<ReturnType<typeof adapter.initialize>> | undefined;
    let ok = false;
    let message = '';
    try {
      health = await adapter.initialize();
      cfg.settings = {
        ...(cfg.settings ?? {}),
        ...(health.cuSerialNumber ? { cuSerial: health.cuSerialNumber } : {}),
        ...(health.firmwareVersion ? { firmwareVersion: health.firmwareVersion } : {}),
        lastHandshakeAt: new Date().toISOString(),
      };
      cfg.markModified('settings');
      ok = true;
      message = `Tremol G03 handshake completed${health.model ? ` (${health.model})` : ''}${health.cuSerialNumber ? ` · CU ${health.cuSerialNumber}` : ''}${health.clockWarning ? '; clock drift exceeds five minutes or could not be read' : ''}`;
    } catch (err: any) {
      message = String(err?.message ?? err).slice(0, 300);
    }
    cfg.lastTest = { at: new Date(), ok, message } as any;
    await cfg.save();
    await logFiscal({ cfg, system: 'tims', operation: 'test', outcome: ok ? 'handshake_ok' : 'handshake_failed', ok, error: ok ? undefined : message, response: health, userId: req.auth!.userId });
    res.json({ data: { ok, message, contacted: true, ...(health ? { health } : {}) } });
    return;
  }
  let ok = false;
  let message = '';
  try {
    if (cfg.kind === 'mpesa') {
      const parts = mpesaParts(cfg);
      const own = openSecrets(cfg);
      const done: string[] = [];
      // Each part is tested with its own Daraja app when it has one.
      if (parts.stk || !own.c2bConsumerKey) { await gatewayFor(cfg, 'stk').testCredentials(); done.push(parts.stk ? 'prompt (STK) keys' : 'keys'); }
      if (parts.c2b && own.c2bConsumerKey) { await gatewayFor(cfg, 'c2b').testCredentials(); done.push('C2B keys'); }
      message = `Daraja OAuth token obtained (${done.join(' and ')})`;
    } else if (cfg.kind === 'payment') {
      message = await paymentGatewayFor(cfg).testCredentials();
    } else if (cfg.kind === 'etims' && cfg.provider === 'digitax') {
      const digitax = new DigitaxClient(String(openSecrets(cfg).apiKey ?? ''));
      const info = await digitax.getEtimsInfo();
      if (!info?.business_id || !info?.tax_pin) throw new Error('DigiTax did not return business_id and tax_pin');
      if (String(info.tax_pin).trim().toUpperCase() !== String(cfg.settings?.tin ?? '').trim().toUpperCase()) throw new Error('The DigiTax API key belongs to KRA PIN ' + String(info.tax_pin) + ', which does not match the configured PIN.');
      const branches = await digitax.getBranches();
      cfg.settings = {
        ...(cfg.settings ?? {}),
        digitaxBusinessId: String(info.business_id),
        digitaxBranchId: String(info.branch_office_id ?? info.id ?? ''),
        digitaxBranchName: String(info.branch_office_name ?? ''),
        digitaxBranchStatusCode: String(info.branch_status_code ?? ''),
        digitaxTaxPin: String(info.tax_pin),
        digitaxBranchCount: branches.length,
        digitaxInfoCheckedAt: new Date().toISOString(),
      };
      cfg.markModified('settings');
      await cfg.save();
      message = 'DigiTax API key verified for ' + String(info.tax_pin) + ' - ' + String(info.branch_office_name ?? 'branch') + ' - business ' + String(info.business_id) + ' - ' + branches.length + ' branches listed. The API key determines Test/LIVE account mode.';
    } else if (cfg.kind === 'etims' && cfg.provider === 'etr') {
      // An ETR device: its program must answer (or its folders be usable) on this computer.
      await etimsGateway(cfg).initialize();
      message = cfg.settings?.connection === 'simulator' ? 'ETR simulator ready' : cfg.settings?.connection === 'folder' ? `Folders ready: ${cfg.settings?.inbox} → ${cfg.settings?.outbox}` : `ETR program answers at ${cfg.settings?.url}`;
    } else if (cfg.kind === 'etims') {
      const reachability = await etimsGateway(cfg).testConnection();
      const initialized = cfg.provider === 'vscu' ? Boolean(cfg.settings?.initializedAt) : Boolean(openSecrets(cfg).cmcKey);
      if (!initialized && cfg.provider !== 'mock') {
        throw new Error(`${reachability} Device is not initialised yet; initialise it before signing invoices.`);
      } else {
        message = `${reachability} ${cfg.provider === 'mock' ? '' : cfg.provider === 'vscu' ? `Initialised VSCU${cfg.settings?.sdcId ? `: SCU ${cfg.settings.sdcId}` : ''}.` : `Initialised: SCU ${cfg.settings?.sdcId ?? '?'}, MRC ${cfg.settings?.mrcNo ?? '?'}.`}`.trim();
      }
    } else if (cfg.kind === 'whatsapp') {
      const wa = new MetaWhatsAppCloudProvider({ phoneNumberId: String(cfg.settings?.phoneNumberId ?? ''), graphApiVersion: String(cfg.settings?.graphApiVersion ?? 'v27.0'), accessToken: String(openSecrets(cfg).accessToken ?? '') });
      const info = await wa.verify();
      message = `Meta WhatsApp Cloud API verified${info.displayPhoneNumber ? ` for ${info.displayPhoneNumber}` : ''}${info.verifiedName ? ` (${info.verifiedName})` : ''}`;
      if (body.to) {
        const sent = await notify({ channel: 'whatsapp', to: body.to, templateKey: 'test', data: { business: req.tenant!.name } });
        message += sent.queued ? '; test template queued' : `; not queued: ${sent.reason}`;
      }
    } else if (cfg.kind === 'email') {
      await createEmailProvider(cfg.provider, cfg.settings ?? {}, openSecrets(cfg)).verify();
      message = 'SMTP connection verified';
      if (body.to) await notify({ channel: 'email', to: body.to, templateKey: 'test', data: { business: req.tenant!.name } });
    } else {
      createSmsProvider(cfg.provider, cfg.settings ?? {}, openSecrets(cfg), cfg.environment);
      if (!body.to) message = 'Configuration is complete; provide a phone number to send a test SMS';
      else {
        const r = await notify({ channel: 'sms', to: body.to, templateKey: 'test', data: { business: req.tenant!.name } });
        message = r.queued ? 'Test SMS queued; check delivery logs' : `Not queued: ${r.reason}`;
      }
    }
    ok = true;
  } catch (err: any) {
    message = err?.message ?? 'Test failed';
  }
  cfg.lastTest = { at: new Date(), ok, message } as any;
  await cfg.save();
  res.json({ data: { ok, message } });
});

/** What would be registered: the short code and URLs, plus anything that would make Safaricom refuse them. */
async function c2bPlan(req: any, cfg: InstanceType<typeof IntegrationConfig>, shortCodeOverride?: string) {
  const t = await runAsPlatform(() => Tenant.findById(req.tenant!._id).lean());
  const urls = callbackUrls(t!._id, t!.callbackToken);
  // Paybill: the Paybill number. Buy Goods: Safaricom registers URLs on the store (head office) number.
  const shortCode = String(shortCodeOverride || c2bShortCodeOf(cfg)).trim();
  const environment = cfg.environment as 'sandbox' | 'production';
  const problems = cfg.provider === 'mock' ? [] : callbackUrlProblems(urls.c2bConfirmation, environment);
  // Plain http is only a warning in the sandbox; everything else stops the registration.
  const blocking = problems.filter((p) => environment === 'production' || !p.startsWith('Use an HTTPS address'));
  if (!/^\d{5,7}$/.test(shortCode)) blocking.unshift('Set the Paybill or store number (5-7 digits) in the M-Pesa configuration first.');
  return { tenant: t!, shortCode, confirmationUrl: urls.c2bConfirmation, validationUrl: urls.c2bValidation, problems, blocking };
}

router.get('/settings/integrations/:id/register-c2b', requirePermission('integrations.manage'), requireIntegrationPin, async (req, res) => {
  const cfg = await IntegrationConfig.findOne({ _id: idParam(req.params.id), kind: 'mpesa' });
  if (!cfg) throw notFound('Integration');
  const { tenant: _t, ...plan } = await c2bPlan(req, cfg);
  res.json({ data: { ...plan, registration: presentConfig(cfg).c2bRegistration ?? null } });
});

/** Registers this business's C2B confirmation and validation URLs with Safaricom for the short code. */
router.post('/settings/integrations/:id/register-c2b', requirePermission('integrations.manage'), requireIntegrationPin, async (req, res) => {
  const body = parse(z.object({ shortCode: z.string().trim().regex(/^\d{5,7}$/, 'Short codes are 5-7 digits').optional() }), req.body ?? {});
  const cfg = await IntegrationConfig.findOne({ _id: idParam(req.params.id), kind: 'mpesa' });
  if (!cfg) throw notFound('Integration');
  if (!cfg.enabled) throw badRequest('Enable this M-Pesa configuration first');
  if (!mpesaParts(cfg).c2b) throw badRequest('Turn on "Customer pays the Paybill/Till (C2B)" for this account first');
  const plan = await c2bPlan(req, cfg, body.shortCode);
  if (plan.blocking.length) throw new AppError(422, 'C2B_URL_INVALID', plan.blocking[0], { problems: plan.blocking });
  let ok = false;
  let message: string;
  let response: unknown;
  try {
    response = await gatewayFor(cfg, 'c2b').registerC2BUrls(plan.confirmationUrl, plan.validationUrl, plan.shortCode);
    ok = true;
    message = `Registered for short code ${plan.shortCode}${(response as any)?.ResponseDescription ? `: ${(response as any).ResponseDescription}` : ''}`;
  } catch (err) {
    message = explainC2BError(err, cfg.environment as 'sandbox' | 'production');
    response = (err as any)?.body;
  }
  // A new registration starts over: "Last payment received" then proves these URLs.
  const previous = cfg.c2bRegistration?.lastConfirmationAt;
  cfg.c2bRegistration = { lastConfirmationAt: ok ? undefined : previous, at: new Date(), ok, message, shortCode: plan.shortCode, confirmationUrl: plan.confirmationUrl, validationUrl: plan.validationUrl } as any;
  await cfg.save();
  await audit(req, { action: ok ? 'integration.c2b_registered' : 'integration.c2b_register_failed', entity: 'IntegrationConfig', entityId: cfg._id, details: { shortCode: plan.shortCode, message } });
  if (!ok) throw new AppError(422, 'C2B_REGISTER_FAILED', message, { response });
  res.json({ data: { ok, message, shortCode: plan.shortCode, confirmationUrl: plan.confirmationUrl, validationUrl: plan.validationUrl, warnings: plan.problems, registration: presentConfig(cfg).c2bRegistration } });
});

/**
 * Proves C2B end to end. Sandbox: Safaricom sends a test payment to the registered URLs. Simulator: the same
 * confirmation is processed directly. Live accounts cannot simulate: pay KES 1 to the Paybill/Till instead.
 */
router.post('/settings/integrations/:id/test-c2b', requirePermission('integrations.manage'), requireIntegrationPin, async (req, res) => {
  const body = parse(z.object({ amount: z.number().int().min(1).max(1000).default(1), phone: z.string().regex(/^2547\d{8}$|^2541\d{8}$/).default('254708374149') }), req.body ?? {});
  const cfg = await IntegrationConfig.findOne({ _id: idParam(req.params.id), kind: 'mpesa' });
  if (!cfg) throw notFound('Integration');
  if (cfg.environment === 'production' && cfg.provider !== 'mock') throw badRequest('Live accounts cannot simulate payments: pay KES 1 to your Paybill/Till and watch "Last payment received" update.');
  const plan = await c2bPlan(req, cfg);
  const buyGoods = cfg.settings?.type === 'till';
  const shortCode = buyGoods ? String(cfg.settings?.tillNumber || plan.shortCode) : plan.shortCode;
  if (cfg.provider === 'mock') {
    const receipt = `TST${Date.now().toString(36).toUpperCase()}`.slice(0, 10);
    await handleC2B(req.tenant!._id, { TransactionType: buyGoods ? 'Buy Goods' : 'Pay Bill', TransID: receipt, TransTime: '20261025120000', TransAmount: String(body.amount), BusinessShortCode: shortCode, BillRefNumber: 'TEST', MSISDN: body.phone, FirstName: 'TEST', LastName: 'PAYMENT' }, 'simulator');
    res.json({ data: { ok: true, message: `Test payment ${receipt} of KES ${body.amount} recorded. It appears under Payments as unallocated.` } });
    return;
  }
  try {
    const r = await gatewayFor(cfg, 'c2b').simulateC2B({ shortCode, amount: body.amount, phone: body.phone, billRef: 'TEST', buyGoods });
    res.json({ data: { ok: true, message: `Safaricom accepted the test payment (${r.ResponseDescription ?? 'accepted'}). When it reaches this server, "Last payment received" updates within a minute.` } });
  } catch (err) {
    throw new AppError(422, 'C2B_TEST_FAILED', explainC2BError(err, 'sandbox'));
  }
});

// ---------- notification templates & logs ----------
router.get('/settings/notifications/templates', requirePermission('integrations.manage'), requireIntegrationPin, async (_req, res) => {
  const overrides = await NotificationTemplate.find({}).lean();
  res.json({ data: { defaults: DEFAULT_TEMPLATES, overrides } });
});
router.put('/settings/notifications/templates', requirePermission('integrations.manage'), requireIntegrationPin, async (req, res) => {
  const body = parse(z.object({
    key: z.enum(Object.keys(DEFAULT_TEMPLATES) as [string, ...string[]]), channel: z.enum(['sms', 'email', 'whatsapp']),
    subject: z.string().max(200).optional(), body: z.string().max(5000).default(''),
    templateName: z.string().trim().regex(/^[a-z0-9_]{2,128}$/i).optional(), language: z.string().regex(/^[a-z]{2,3}_[A-Z]{2}$/).optional(),
    parameterKeys: z.array(z.string().regex(/^\w{1,60}$/)).max(20).default([]),
  }).superRefine((value, ctx) => {
    if (value.channel === 'whatsapp' && !value.templateName) ctx.addIssue({ code: 'custom', path: ['templateName'], message: 'Enter the approved Meta template name' });
    if (value.channel !== 'whatsapp' && !value.body.trim()) ctx.addIssue({ code: 'custom', path: ['body'], message: 'Message body is required' });
  }), req.body);
  const t = await NotificationTemplate.findOneAndUpdate({ key: body.key, channel: body.channel }, { $set: { subject: body.subject, body: body.body, templateName: body.templateName, language: body.language ?? 'en_US', parameterKeys: body.parameterKeys } }, { upsert: true, new: true });
  res.json({ data: t });
});
router.get('/settings/notifications/logs', requirePermission('integrations.manage'), requireIntegrationPin, async (req, res) => {
  const q = parse(pagination.extend({ status: z.string().optional(), channel: z.string().optional() }), req.query);
  const filter: Record<string, unknown> = { tenantId: req.tenant!._id };
  if (q.status) filter.status = q.status;
  if (q.channel) filter.channel = q.channel;
  const [data, total] = await Promise.all([NotificationLog.find(filter).sort({ createdAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(), NotificationLog.countDocuments(filter)]);
  res.json({ data, total, page: q.page, limit: q.limit });
});

// ---------- audit trail ----------
router.get('/audit', requirePermission('audit.read'), async (req, res) => {
  const q = parse(pagination.extend({ entity: z.string().optional(), entityId: z.string().optional(), action: z.string().optional(), userId: objectId.optional(), from: z.coerce.date().optional(), to: z.coerce.date().optional() }), req.query);
  const filter: Record<string, unknown> = {};
  if (q.entity) filter.entity = q.entity;
  if (q.entityId) filter.entityId = q.entityId;
  if (q.action) filter.action = { $regex: `^${q.action.replace(/[^\w.]/g, '')}` };
  if (q.userId) filter['actor.id'] = q.userId;
  if (q.from || q.to) filter.at = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) };
  const [data, total] = await Promise.all([AuditLog.find(filter).sort({ at: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(), AuditLog.countDocuments(filter)]);
  res.json({ data, total, page: q.page, limit: q.limit });
});

/**
 * Checks the audit trail: every signed entry must still match its signature (edited entries do not), and each
 * server's entry numbers must run without gaps (a gap is a deleted entry, or an action that was rolled back).
 */
router.get('/audit/verify', requirePermission('audit.read'), async (req, res) => {
  const tenantId = req.tenant!._id;
  const altered: { id: unknown; origin: string; seq: number; action: string; at: Date }[] = [];
  const gaps: { origin: string; from: number; to: number }[] = [];
  const counts = new Map<string, number>();
  let unsigned = 0;
  let last: { origin: string; seq: number } | null = null;
  const cursor = AuditLog.find({}, { ip: 0 }).sort({ origin: 1, seq: 1 }).lean().cursor();
  for await (const e of cursor) {
    if (!e.sig || !e.origin || !e.seq) { unsigned++; continue; }
    counts.set(e.origin, (counts.get(e.origin) ?? 0) + 1);
    if (auditSignature(auditSigningText({ ...e, tenantId } as any)) !== e.sig && altered.length < 100) altered.push({ id: e._id, origin: e.origin, seq: e.seq, action: e.action, at: e.at });
    if (last && last.origin === e.origin && e.seq > last.seq + 1 && gaps.length < 100) gaps.push({ origin: e.origin, from: last.seq + 1, to: e.seq - 1 });
    last = { origin: e.origin, seq: e.seq };
  }
  await audit(req, { action: 'audit.verified', details: { altered: altered.length, gaps: gaps.length } });
  res.json({ data: { ok: altered.length === 0, checked: [...counts.values()].reduce((a, b) => a + b, 0), servers: Object.fromEntries(counts), unsigned, altered, gaps,
    note: 'Altered: the entry was changed after it was written. Gaps: numbers missing, from deleted entries or from actions that were cancelled before they finished. Entries from before signing started are counted as unsigned.' } });
});

// ---------- repairs (electronics) ----------
router.get('/repairs', requirePermission('sales.create'), requireModule('repairs'), async (req, res) => {
  const q = parse(pagination.extend({ status: z.string().optional() }), req.query);
  const filter: Record<string, unknown> = q.status ? { status: q.status } : {};
  if (q.q) filter.$or = [{ number: q.q }, { serial: q.q }, { customerPhone: q.q }];
  const [data, total] = await Promise.all([RepairTicket.find(filter).sort({ createdAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(), RepairTicket.countDocuments(filter)]);
  res.json({ data, total, page: q.page, limit: q.limit });
});
router.post('/repairs', requirePermission('sales.create'), requireModule('repairs'), async (req, res) => {
  const body = parse(z.object({ customerId: objectId.optional(), customerName: z.string().max(120).optional(), customerPhone: z.string().max(30).optional(), productId: objectId.optional(), itemDescription: z.string().trim().min(2).max(300), serial: z.string().max(80).optional(), fault: z.string().max(1000).optional(), estimateCents: positiveCents.optional(), technician: z.string().max(80).optional() }), req.body);
  let underWarranty = false;
  if (body.serial) {
    const { SerialItem } = await import('../../models/index.js');
    const s = await SerialItem.findOne({ serial: body.serial }).lean();
    underWarranty = Boolean(s?.warrantyEndsAt && s.warrantyEndsAt > new Date());
  }
  const number = await nextDocumentNumber('repair', 'RPR', new Date(), req.tenant?.settings?.timezone ?? 'Africa/Nairobi');
  const r = await RepairTicket.create({ ...body, number, underWarranty, createdBy: req.auth!.userId });
  res.status(201).json({ data: r });
});
router.patch('/repairs/:id', requirePermission('sales.create'), requireModule('repairs'), async (req, res) => {
  const body = parse(z.object({ status: z.enum(['received', 'diagnosing', 'awaiting_parts', 'repairing', 'ready', 'collected', 'cancelled']).optional(), chargeCents: positiveCents.optional(), technician: z.string().max(80).optional(), note: z.string().max(1000).optional() }), req.body);
  const r = await RepairTicket.findById(idParam(req.params.id));
  if (!r) throw notFound('Repair');
  if (body.status) r.status = body.status;
  if (body.chargeCents !== undefined) r.chargeCents = body.chargeCents;
  if (body.technician) r.technician = body.technician;
  if (body.note) r.notes.push({ at: new Date(), by: req.auth!.userId, text: body.note });
  await r.save();
  res.json({ data: r });
});

router.use(roleRoutes);
export const settingsRoutes = router;
export type { ModuleKey };
