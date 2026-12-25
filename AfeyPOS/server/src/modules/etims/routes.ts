import { Router } from 'express';
import { z } from 'zod';
import { IntegrationConfig, Product, Sale, SaleReturn, Till } from '../../models/index.js';
import { idParam, objectId, parse } from '../../http/validate.js';
import { requireIntegrationPin, requirePermission } from '../../http/auth.js';
import { AppError, notFound } from '../../lib/errors.js';
import { env } from '../../config/env.js';
import { detectEtr } from './detect.js';
import { audit } from '../../lib/audit.js';
import { enqueue } from '../../jobs/queue.js';
import { etimsDevicesForTill, seedEtimsCounters, sweepFiscalQueue } from './service.js';
import { openSecrets, sealSecrets } from '../integrations/configs.js';
import type { EtimsGateway } from '../../integrations/etims/client.js';
import { etimsGateway, queueItemRegistration } from './service.js';
import { TremolZfpClient } from '../../integrations/etims/tremol.js';
import { fiscalRoutes } from './fiscalRoutes.js';
import { FISCAL_NEEDS_ATTENTION, FISCAL_OPEN } from '../../integrations/fiscal/adapter.js';

const router = Router();
router.use(fiscalRoutes);

/** Device initialisation: KRA returns the SCU id, MRC number and the communication key used on every call. */
router.post('/settings/integrations/:id/etims/initialize', requirePermission('integrations.manage'), requireIntegrationPin, async (req, res) => {
  const cfg = await IntegrationConfig.findOne({ _id: idParam(req.params.id), kind: 'etims' });
  if (!cfg) throw notFound('eTIMS configuration');
  if (cfg.provider === 'etr') throw new AppError(501, 'TIMS_ADAPTER_UNAVAILABLE', 'This legacy ETR configuration belongs to TIMS. No approved manufacturer adapter is installed, so no device or fiscal request was sent.');
  if (!(cfg.provider === 'etr' && cfg.settings?.connection === 'tremol_g03') && (cfg.settings?.initializedAt || cfg.settings?.sdcId || openSecrets(cfg).cmcKey)) {
    throw new AppError(409, 'ETIMS_ALREADY_INITIALIZED', 'This configuration already has an initialized fiscal device. Do not initialize it again because the device counters or KRA key may advance. Disable it and create a replacement integration if the device needs to be initialized again.');
  }
  const outstanding = await Promise.all([
    Sale.countDocuments({ 'etims.configId': cfg._id, 'etims.status': { $in: FISCAL_OPEN } }),
    SaleReturn.countDocuments({ 'etims.configId': cfg._id, 'etims.status': { $in: FISCAL_OPEN } }),
  ]);
  if (outstanding.some(Boolean)) {
    throw new AppError(409, 'ETIMS_PENDING_BEFORE_INITIALIZE', 'Resolve or reconcile invoices already assigned to this device before initializing it. VSCU initialization can advance its invoice and receipt counters.');
  }
  let info: Awaited<ReturnType<EtimsGateway['initialize']>>;
  try {
    info = await etimsGateway(cfg).initialize();
  } catch (err: any) {
    // Keep the cause visible on the integration card as well as in the immediate response.
    try {
      cfg.lastTest = { at: new Date(), ok: false, message: err?.message ?? 'Could not initialise the eTIMS device' } as any;
      await cfg.save();
    } catch {
      // Preserve the initialization error if its diagnostic status could not be saved.
    }
    throw err;
  }
  await seedEtimsCounters(cfg._id, info);
  cfg.settings = { ...(cfg.settings ?? {}), ...(info.sdcId ? { sdcId: info.sdcId } : {}), ...(info.cuSerial ? { cuSerial: info.cuSerial } : {}), ...(info.vscuApiVersion ? { vscuApiVersion: info.vscuApiVersion } : {}), mrcNo: info.mrcNo, registeredName: info.taxprNm, branchName: info.bhfNm, initializedAt: new Date().toISOString() };
  cfg.markModified('settings');
  if (info.cmcKey) cfg.secretsEnc = sealSecrets(cfg._id, { ...openSecrets(cfg), cmcKey: info.cmcKey });
  cfg.lastTest = { at: new Date(), ok: true, message: info.cuSerial ? `Connected Tremol CU ${info.cuSerial}` : cfg.provider === 'vscu' ? `VSCU initialised${info.sdcId ? `: SCU ${info.sdcId}` : ''}` : `Initialised: SCU ${info.sdcId ?? '?'}` } as any;
  await cfg.save();
  await sweepFiscalQueue();
  await audit(req, { action: 'etims.initialized', entity: 'IntegrationConfig', entityId: cfg._id, details: { sdcId: info.sdcId, cuSerial: info.cuSerial, mrcNo: info.mrcNo } });
  res.json({ data: { sdcId: info.sdcId, cuSerial: info.cuSerial, mrcNo: info.mrcNo, taxpayer: info.taxprNm, branch: info.bhfNm } });
});

/**
 * "Find ETR on this computer": ETR programs, the local addresses they answer on, inbox/outbox folders and the
 * device among USB / COM ports, for the owner to pick. Only on the computer the device can be plugged into.
 */
router.get('/etims/etr/detect', requirePermission('integrations.manage'), requireIntegrationPin, async (_req, res) => {
  if (env().DEPLOYMENT_MODE === 'hq') throw new AppError(409, 'ETR_ON_SHOP_COMPUTER', 'This is the online head office: an ETR device is plugged into the shop computer. Open Afey POS on the shop computer (the branch server) to find it.');
  res.json({ data: await detectEtr() });
});

/** The KRA ETR devices this till may sign with, so it can be chosen when a shop has more than one. */
router.post('/settings/etims/tremol/finddevice', requirePermission('integrations.manage'), requireIntegrationPin, async (req, res) => {
  if (env().DEPLOYMENT_MODE === 'hq') throw new AppError(409, 'ETR_ON_SHOP_COMPUTER', 'Find the Tremol device from the shop computer running ZFPLabServer.');
  const body = parse(z.object({ url: z.string().trim().url().max(200).optional() }), req.body);
  const answer = await new TremolZfpClient({ url: body.url || 'http://127.0.0.1:4444' }).findDevice();
  const safeField = /^(ip|ipaddr|ipaddress|currentip|com|comport|currentcomport|serialport|port|currentport|tcpport|baud|baudrate|currentbaudrate|tcp|isworkingontcp|istcp|devicetype|deviceid|devicename|model|serialnumber|macaddress)$/i;
  const attrs = Object.fromEntries(Object.entries(answer.attrs).filter(([key]) => safeField.test(key.split('.').pop()!.replace(/[^a-z0-9]/gi, ''))).slice(0, 40).map(([key, value]) => [key.slice(0, 80), value.slice(0, 200)]));
  res.json({ data: { code: answer.code, attrs } });
});

router.get('/etims/devices', requirePermission('sales.create'), async (req, res) => {
  const q = parse(z.object({ tillId: objectId.optional() }), req.query);
  const till = q.tillId ? await Till.findById(q.tillId).lean() : null;
  const devices = await etimsDevicesForTill(till?.branchId, till?._id);
  res.json({
    data: devices.map((c, i) => ({
      id: c._id, name: c.name, mode: c.provider === 'vscu' ? 'vscu' : c.provider === 'digitax' ? 'digitax' : c.provider === 'etr' ? 'etr' : c.provider === 'mock' ? 'simulator' : 'oscu', environment: c.environment, isDefault: i === 0,
      tin: c.settings?.tin ?? '', bhfId: c.settings?.bhfId ?? '00', serial: c.settings?.dvcSrlNo ?? c.settings?.cuSerial ?? c.settings?.sdcId ?? '', initialised: c.provider === 'digitax' ? Boolean(c.settings?.digitaxBusinessId) : Boolean(c.settings?.initializedAt || c.settings?.sdcId),
    })),
  });
});

/** Cached KRA classifications used by product forms; only live KRA codes are offered in the picker. */
router.get('/etims/item-classes', requirePermission('products.read'), async (_req, res) => {
  const configs = await IntegrationConfig.find({ kind: 'etims', enabled: true }).lean();
  const classes = new Map<string, any>();
  const digitaxEnabled = configs.some((cfg) => cfg.provider === 'digitax');
  let updatedAt: string | undefined;
  for (const cfg of configs) {
    const s: any = cfg.settings ?? {};
    for (const item of s.kraItemClasses ?? []) {
      if (item?.useYn === 'N' || !/^\d{10}$/.test(String(item?.itemClsCd ?? ''))) continue;
      classes.set(item.itemClsCd, { code: item.itemClsCd, name: item.itemClsNm, level: item.itemClsLvl, taxTyCd: item.taxTyCd, source: cfg.name });
    }
    if (s.kraItemClassesUpdatedAt && (!updatedAt || String(s.kraItemClassesUpdatedAt) > updatedAt)) updatedAt = String(s.kraItemClassesUpdatedAt);
  }
  res.json({ data: { classes: [...classes.values()].sort((a, b) => a.code.localeCompare(b.code)), updatedAt, digitaxEnabled } });
});

/** Manually refresh code lists from each initialized OSCU/VSCU using the VSCU spec's lastReqDt cursor. */
router.post('/etims/item-classes/refresh', requirePermission('integrations.manage'), requireIntegrationPin, async (_req, res) => {
  const configs = await IntegrationConfig.find({ kind: 'etims', enabled: true, provider: { $in: ['oscu', 'vscu'] } });
  const warnings: string[] = [];
  let refreshed = 0;
  for (const cfg of configs) {
    const s: any = cfg.settings ?? {};
    if (cfg.provider === 'vscu' && !s.initializedAt || cfg.provider === 'oscu' && !openSecrets(cfg).cmcKey) {
      warnings.push(`${cfg.name}: initialize the device before syncing KRA item classifications`);
      continue;
    }
    try {
      const gw = etimsGateway(cfg);
      if (!gw.selectItemClasses) {
        warnings.push(`${cfg.name}: this provider cannot retrieve KRA item classifications`);
        continue;
      }
      const since = /^\d{14}$/.test(String(s.kraItemClassesLastReqDt ?? '')) ? String(s.kraItemClassesLastReqDt) : '20000101000000';
      const result = await gw.selectItemClasses(since);
      const merged = new Map<string, any>((s.kraItemClasses ?? []).map((x: any) => [String(x.itemClsCd), x]));
      for (const item of result.itemClsList) {
        const code = String(item.itemClsCd ?? '');
        const name = String(item.itemClsNm ?? '').trim();
        if (!/^\d{10}$/.test(code) || !name) continue;
        merged.set(code, {
          itemClsCd: code, itemClsNm: name,
          ...(Number.isFinite(Number(item.itemClsLvl)) ? { itemClsLvl: Number(item.itemClsLvl) } : {}),
          ...(item.taxTyCd ? { taxTyCd: item.taxTyCd } : {}),
          useYn: item.useYn === 'N' ? 'N' : 'Y',
        });
      }
      s.kraItemClasses = [...merged.values()];
      s.kraItemClassesLastReqDt = result.resultDt;
      s.kraItemClassesUpdatedAt = new Date().toISOString();
      cfg.settings = s;
      cfg.markModified('settings');
      await cfg.save();
      refreshed += 1;
    } catch (err: any) {
      warnings.push(`${cfg.name}: ${String(err?.message ?? err).slice(0, 200)}`);
    }
  }
  const all = await IntegrationConfig.find({ kind: 'etims', enabled: true }).lean();
  const classes = new Map<string, any>();
  let updatedAt: string | undefined;
  for (const cfg of all) {
    const s: any = cfg.settings ?? {};
    for (const item of s.kraItemClasses ?? []) {
      if (item?.useYn === 'N' || !/^\d{10}$/.test(String(item?.itemClsCd ?? ''))) continue;
      classes.set(item.itemClsCd, { code: item.itemClsCd, name: item.itemClsNm, level: item.itemClsLvl, taxTyCd: item.taxTyCd, source: cfg.name });
    }
    if (s.kraItemClassesUpdatedAt && (!updatedAt || String(s.kraItemClassesUpdatedAt) > updatedAt)) updatedAt = String(s.kraItemClassesUpdatedAt);
  }
  res.json({ data: { refreshed, classes: [...classes.values()].sort((a, b) => a.code.localeCompare(b.code)), updatedAt, warnings } });
});

router.get('/etims/status', requirePermission('reports.financial'), async (_req, res) => {
  const [configs, sales, returns, failedSales, failedReturns, pendingSales, unregistered] = await Promise.all([
    IntegrationConfig.find({ kind: 'etims' }).lean(),
    Sale.aggregate([{ $match: { 'etims.status': { $exists: true } } }, { $group: { _id: '$etims.status', n: { $sum: 1 } } }]),
    SaleReturn.aggregate([{ $match: { 'etims.status': { $exists: true } } }, { $group: { _id: '$etims.status', n: { $sum: 1 } } }]),
    Sale.find({ 'etims.status': { $in: FISCAL_NEEDS_ATTENTION } }, { number: 1, totalCents: 1, completedAt: 1, etims: 1 }).sort({ completedAt: -1 }).limit(100).lean(),
    SaleReturn.find({ 'etims.status': { $in: FISCAL_NEEDS_ATTENTION } }, { number: 1, refundCents: 1, createdAt: 1, etims: 1 }).sort({ createdAt: -1 }).limit(100).lean(),
    Sale.find({ 'etims.status': { $in: FISCAL_OPEN } }, { number: 1, totalCents: 1, completedAt: 1, etims: 1 }).sort({ completedAt: 1 }).limit(100).lean(),
    Product.countDocuments({ active: true, 'etims.registeredAt': { $exists: false } }),
  ]);
  res.json({
    data: {
      configs: configs.map((c) => ({ id: c._id, name: c.name, provider: c.provider, environment: c.environment, branchIds: c.branchIds, tin: c.settings?.tin, bhfId: c.settings?.bhfId, sdcId: c.settings?.sdcId, mrcNo: c.settings?.mrcNo, digitaxBusinessId: c.settings?.digitaxBusinessId, digitaxBranchName: c.settings?.digitaxBranchName, digitaxBranchId: c.settings?.digitaxBranchId, initializedAt: c.settings?.initializedAt, enabled: c.enabled })),
      sales: Object.fromEntries(sales.map((s) => [s._id, s.n])),
      returns: Object.fromEntries(returns.map((s) => [s._id, s.n])),
      failed: [...failedSales.map((s) => ({ kind: 'sale', ...s })), ...failedReturns.map((s) => ({ kind: 'return', ...s }))],
      pending: pendingSales,
      unregisteredProducts: unregistered,
    },
  });
});

/** Re-submit a failed invoice (after fixing e.g. an item classification). */
router.post('/etims/retry', requirePermission('reports.financial'), requireIntegrationPin, async (req, res) => {
  const body = parse(z.object({ kind: z.enum(['sale', 'return']), id: objectId }), req.body);
  const model = body.kind === 'sale' ? Sale : SaleReturn;
  // An invoice that may already be recorded is not simply resent: it goes through reconciliation.
  const doc: any = await (model as typeof Sale).findById(body.id, { etims: 1 }).lean();
  const linkedConfig = doc?.etims?.configId ? await IntegrationConfig.findById(doc.etims.configId, { provider: 1 }).lean() : null;
  const digitaxRetry = linkedConfig?.provider === 'digitax';
  if (digitaxRetry && doc.etims.digitaxMayHaveReached && doc.etims.digitaxStatus !== 'FAILED') throw new AppError(409, 'FISCAL_RECONCILE', 'DigiTax may already have this invoice. Check DigiTax and use Fiscal devices reconciliation before any resend.');
  if (doc?.etims?.status === 'requires_reconciliation') throw new AppError(409, 'FISCAL_RECONCILE', 'This invoice may already be recorded on the device. Open it under Fiscal devices → Transactions to reconcile it.');
  if (doc?.etims?.status === 'processing') throw new AppError(409, 'FISCAL_BUSY', 'This invoice is being sent right now');
  // Older ETR attempts classified a 2xx answer without a recognized CU invoice as "rejected".
  // The device may already have fiscalized it, so route those retries through reconciliation/status lookup.
  const unparsedEtrAnswer = doc?.etims?.status === 'rejected' && String(doc?.etims?.error ?? '').startsWith('ETR device did not sign the invoice:');
  const savedEtrAnswer = doc?.etims?.status === 'awaiting_confirmation' && String(doc?.etims?.error ?? '').startsWith('ETR program answered without a recognized CU invoice number:');
  const preserveEtrAnswer = unparsedEtrAnswer || savedEtrAnswer;
  const next = doc?.etims?.status === 'awaiting_confirmation' || unparsedEtrAnswer ? 'awaiting_confirmation' : 'pending';
  const update: Record<string, unknown> = { $set: { 'etims.status': next, 'etims.statusChangedAt': new Date(), ...(digitaxRetry && doc?.etims?.digitaxStatus === 'FAILED' ? { 'etims.resendConfirmedBy': req.auth!.userId } : {}) } };
  if (!preserveEtrAnswer) update.$unset = { 'etims.error': 1 };
  const r = await (model as typeof Sale).updateOne({ _id: body.id, 'etims.status': { $in: ['failed', 'rejected', 'pending', 'device_disconnected', 'awaiting_confirmation'] } }, update);
  if (!r.matchedCount) throw notFound('Unsigned invoice');
  await enqueue('etims.submit', { kind: body.kind, id: String(body.id) }, { maxAttempts: 60, dedupeKey: `etims:${body.kind}:${body.id}:retry:${Date.now()}` });
  await audit(req, { action: 'etims.retry', details: body });
  res.json({ data: { queued: true } });
});

/** Register every active product as an eTIMS item (first setup, or after adding a device). */
router.post('/etims/items/register-all', requirePermission('integrations.manage'), requireIntegrationPin, async (req, res) => {
  const ids = await Product.find({ active: true }, { _id: 1 }).lean();
  for (const p of ids) await queueItemRegistration(p._id, req.capabilities!);
  res.json({ data: { queued: ids.length } });
});

export const etimsRoutes = router;
