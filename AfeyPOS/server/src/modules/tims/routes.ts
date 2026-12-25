/** TIMS configuration routing and reconciliation endpoints. eTIMS endpoints remain in their own module. */
import { Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { IntegrationConfig, Sale, SaleReturn, Till } from '../../models/index.js';
import { requireIntegrationPin, requirePermission, assertBranchAccess } from '../../http/auth.js';
import { idParam, objectId, parse } from '../../http/validate.js';
import { forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { audit } from '../../lib/audit.js';
import { enqueue } from '../../jobs/queue.js';
import { etimsDevicesForTill } from '../etims/service.js';
import { EtrProgramTimsAdapter } from '../../integrations/tims/etrProgram.js';
import { timsDevicesForTill, retryTimsDocument, runTimsReport } from './service.js';

const router = Router();

router.post('/tims/reports/:type', requirePermission('integrations.manage'), requireIntegrationPin, async (req, res) => {
  const type = z.enum(['X', 'Z']).parse(String(req.params.type).toUpperCase());
  const body = parse(z.object({ configId: objectId }), req.body);
  const cfg = await IntegrationConfig.findOne({ _id: body.configId, kind: 'tims' }).lean();
  if (!cfg) throw notFound('TIMS control-unit configuration');
  if (req.auth!.branchIds.length && cfg.branchIds?.length && !cfg.branchIds.some((id: any) => req.auth!.branchIds.some((allowed) => String(allowed) === String(id)))) {
    throw forbidden('You do not have access to this TIMS control unit.');
  }
  const result = await runTimsReport(new Types.ObjectId(body.configId), type, req.auth!.userId);
  await audit(req, { action: `tims.report_${type.toLowerCase()}`, entity: 'IntegrationConfig', entityId: cfg._id, details: { name: cfg.name, type } });
  res.json({ data: { type, result } });
});

/** HS choices come from the configured G03 itself (ReadHScodeNumber + ReadHScode), not a guessed local list. */
router.get('/tims/hs-codes', requirePermission('products.read'), async (req, res) => {
  const q = parse(z.object({ configId: objectId.optional() }), req.query);
  const rows = await IntegrationConfig.find({
    kind: 'tims', provider: 'etr', enabled: true,
    'settings.connection': 'tremol_g03',
  }).sort({ isDefault: -1, createdAt: 1 }).lean();
  const allowed = rows.filter((cfg) => !req.auth!.branchIds.length || !cfg.branchIds?.length || cfg.branchIds.some((id: any) => req.auth!.branchIds.some((branch) => String(branch) === String(id))));
  const cfg = q.configId ? allowed.find((item) => String(item._id) === String(q.configId)) : allowed[0];
  if (!cfg) {
    if (q.configId && rows.some((item) => String(item._id) === String(q.configId))) throw forbidden('You do not have access to this Tremol G03.');
    if (q.configId) throw notFound('Enabled Tremol G03 configuration');
    res.json({ data: { available: false, configId: null, configName: '', cuSerial: '', noHsCode: { code: '', name: 'NO HS CODE', vatRate: 0, exempt: false, available: false }, vatRates: null, codes: [] } });
    return;
  }
  const { codes, vatRates } = await new EtrProgramTimsAdapter(cfg as any).readHSCodes();
  const noHsRow = codes.find((item) => !item.code && !item.exempt);
  res.json({ data: {
    available: true,
    configId: String(cfg._id), configName: cfg.name, cuSerial: cfg.settings?.cuSerial ?? '',
    noHsCode: {
      code: '', name: 'NO HS CODE', vatRate: noHsRow?.vatRate ?? vatRates.A, exempt: false,
      available: Boolean(noHsRow && Math.abs(noHsRow.vatRate - vatRates.A) < 0.001),
    },
    vatRates,
    codes: codes.filter((item) => /^\d{4}\.\d{2}\.\d{2}$/.test(item.code)),
  } });
});

router.get('/fiscal/signing-devices', requirePermission('sales.create'), async (req, res) => {
  const q = parse(z.object({ tillId: objectId.optional() }), req.query);
  const till = q.tillId ? await Till.findById(q.tillId).lean() : null;
  if (q.tillId && !till) throw notFound('Till');
  if (till) assertBranchAccess(req, till.branchId);
  const branchId = till?.branchId;
  const [etims, tims] = await Promise.all([etimsDevicesForTill(branchId, till?._id), timsDevicesForTill(branchId, till?._id)]);
  const rows = [
    ...etims.filter((c) => c.provider !== 'etr').map((c) => ({
      id: String(c._id), name: c.name, system: 'etims' as const,
      mode: c.provider === 'vscu' ? 'vscu' : c.provider === 'digitax' ? 'digitax' : c.provider === 'mock' ? 'simulator' : 'oscu',
      environment: c.environment, serial: c.settings?.dvcSrlNo ?? c.settings?.sdcId ?? '', isDefault: Boolean(c.isDefault),
      initialised: c.provider === 'digitax' ? Boolean(c.settings?.digitaxBusinessId) : c.provider === 'mock' ? Boolean(c.settings?.initializedAt) : Boolean(c.settings?.initializedAt || c.settings?.sdcId || c.settings?.bhfId),
    })),
    ...tims.map((c) => ({
      id: String(c._id), name: c.name, system: 'tims' as const, mode: c.settings?.connection === 'simulator' ? 'simulator' : 'control unit',
      environment: c.environment, serial: c.settings?.cuSerial ?? '', isDefault: Boolean(c.isDefault),
      initialised: Boolean(c.settings?.connection === 'tremol_g03' && c.settings?.kraApproved === true && c.settings?.lastHandshakeAt),
    })),
  ].sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  res.json({ data: rows });
});

router.get('/tims/status', requirePermission('reports.financial'), async (req, res) => {
  const branch = req.auth!.branchIds.length ? { branchId: { $in: req.auth!.branchIds } } : {};
  const [sales, returns, devices] = await Promise.all([
    Sale.aggregate([{ $match: { ...branch, 'tims.status': { $exists: true } } }, { $group: { _id: '$tims.status', count: { $sum: 1 } } }]),
    SaleReturn.aggregate([{ $match: { ...branch, 'tims.status': { $exists: true } } }, { $group: { _id: '$tims.status', count: { $sum: 1 } } }]),
    IntegrationConfig.find({ kind: { $in: ['tims', 'etims'] }, provider: 'etr' }).sort({ createdAt: 1 }).lean(),
  ]);
  const counts: Record<string, number> = {};
  for (const row of [...sales, ...returns]) counts[row._id] = (counts[row._id] ?? 0) + row.count;
  res.json({ data: { counts, devices: devices.map((d) => ({
    id: d._id, name: d.name, manufacturer: d.settings?.manufacturer ?? (d.settings?.connection === 'tremol_g03' ? 'Tremol' : undefined),
    model: d.settings?.model ?? d.settings?.deviceType, serial: d.settings?.cuSerial, environment: d.environment,
    documentation: new EtrProgramTimsAdapter(d as any).getCapabilities().documentation,
    kraApproved: d.settings?.kraApproved === true, lastHandshakeAt: d.settings?.lastHandshakeAt ?? null,
  })) } });
});

router.get('/tims/transactions', requirePermission('reports.financial'), async (req, res) => {
  const q = parse(z.object({ status: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }), req.query);
  const filter: Record<string, unknown> = { 'tims.status': q.status ? q.status : { $exists: true } };
  if (req.auth!.branchIds.length) filter.branchId = { $in: req.auth!.branchIds };
  const [sales, returns] = await Promise.all([
    Sale.find(filter).sort({ completedAt: -1 }).limit(q.limit).lean(),
    SaleReturn.find(filter).sort({ createdAt: -1 }).limit(q.limit).lean(),
  ]);
  res.json({ data: [
    ...sales.map((doc: any) => ({ kind: 'sale', id: doc._id, number: doc.number, branchId: doc.branchId, amountCents: doc.totalCents, tims: doc.tims, at: doc.completedAt })),
    ...returns.map((doc: any) => ({ kind: 'return', id: doc._id, number: doc.number, branchId: doc.branchId, amountCents: doc.refundCents, tims: doc.tims, at: doc.createdAt })),
  ].sort((a, b) => new Date(b.at ?? 0).getTime() - new Date(a.at ?? 0).getTime()).slice(0, q.limit) });
});

router.post('/tims/retry', requirePermission('reports.financial'), requireIntegrationPin, async (req, res) => {
  const body = parse(z.object({ kind: z.enum(['sale', 'return']), id: objectId }), req.body);
  const doc: any = body.kind === 'sale'
    ? await Sale.findById(body.id).lean()
    : await SaleReturn.findById(body.id).lean();
  if (!doc) throw notFound(body.kind === 'sale' ? 'Sale' : 'Return');
  assertBranchAccess(req, doc.branchId);
  await retryTimsDocument(body.kind, new Types.ObjectId(body.id));
  await audit(req, { action: 'tims.retry', entity: body.kind === 'sale' ? 'Sale' : 'SaleReturn', entityId: body.id, details: { number: doc.number } });
  res.json({ data: { queued: true } });
});

const reconcile = z.discriminatedUnion('action', [
  z.object({ action: z.literal('check') }),
  z.object({ action: z.literal('resend'), note: z.string().trim().min(5).max(500) }),
  z.object({ action: z.literal('record'), note: z.string().trim().min(5).max(500), cuInvoiceNo: z.string().trim().min(4).max(80), cuSerial: z.string().trim().min(4).max(80), rcptSign: z.string().trim().min(4).max(120), qrUrl: z.string().url().max(500).optional(), fiscalDateTime: z.string().max(80).optional() }),
  z.object({ action: z.literal('mark_failed'), note: z.string().trim().min(5).max(500) }),
]);

router.post('/tims/transactions/:kind/:id/reconcile', requirePermission('integrations.manage'), requireIntegrationPin, async (req, res) => {
  const kind = z.enum(['sale', 'return']).parse(req.params.kind);
  const body = parse(reconcile, req.body);
  const id = idParam(req.params.id);
  const doc: any = kind === 'sale'
    ? await Sale.findById(id).lean()
    : await SaleReturn.findById(id).lean();
  if (!doc?.tims) throw notFound('TIMS transaction');
  assertBranchAccess(req, doc.branchId);
  if (doc.tims.status === 'signed') throw unprocessable('This TIMS invoice is already fiscalized.', 'FISCAL_ALREADY_SIGNED');
  const now = new Date();
  const updateDocument = (update: Record<string, unknown>) => kind === 'sale'
    ? Sale.updateOne({ _id: doc._id }, update)
    : SaleReturn.updateOne({ _id: doc._id }, update);
  if (body.action === 'check') {
    await updateDocument({ $set: { 'tims.status': 'awaiting_confirmation', 'tims.statusChangedAt': now } });
    await enqueue('tims.submit', { kind, id: String(doc._id) }, { maxAttempts: 60, dedupeKey: `tims:${kind}:${doc._id}:check:${now.getTime()}` });
  } else if (body.action === 'resend') {
    await updateDocument({ $set: { 'tims.status': 'pending', 'tims.resendConfirmedBy': req.auth!.userId, 'tims.reconcileNote': body.note, 'tims.statusChangedAt': now }, $unset: { 'tims.error': 1 } });
    await enqueue('tims.submit', { kind, id: String(doc._id) }, { maxAttempts: 60, dedupeKey: `tims:${kind}:${doc._id}:resend:${now.getTime()}` });
  } else if (body.action === 'record') {
    await updateDocument({ $set: { 'tims.status': 'signed', 'tims.cuInvoiceNo': body.cuInvoiceNo, 'tims.cuSerial': body.cuSerial, 'tims.rcptSign': body.rcptSign, 'tims.qrUrl': body.qrUrl ?? '', 'tims.fiscalDateTime': body.fiscalDateTime ?? '', 'tims.via': 'manual', 'tims.signedAt': now, 'tims.reconciledBy': req.auth!.userId, 'tims.reconciledAt': now, 'tims.reconcileNote': body.note, 'tims.statusChangedAt': now }, $unset: { 'tims.error': 1, 'tims.claimUntil': 1 } });
  } else {
    await updateDocument({ $set: { 'tims.status': 'failed', 'tims.error': `Marked not fiscalized: ${body.note}`, 'tims.reconciledBy': req.auth!.userId, 'tims.reconciledAt': now, 'tims.reconcileNote': body.note, 'tims.statusChangedAt': now }, $unset: { 'tims.claimUntil': 1 } });
  }
  await audit(req, { action: `tims.reconcile_${body.action}`, entity: kind === 'sale' ? 'Sale' : 'SaleReturn', entityId: doc._id, details: { number: doc.number, from: doc.tims.status, action: body.action, note: 'note' in body ? body.note : undefined } });
  res.json({ data: { status: body.action === 'record' ? 'signed' : body.action === 'mark_failed' ? 'failed' : body.action === 'check' ? 'awaiting_confirmation' : 'pending' } });
});

export const timsRoutes = router;
