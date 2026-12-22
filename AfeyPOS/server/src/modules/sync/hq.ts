/**
 * Head-office side of branch sync. Branch servers authenticate with their branch's sync token
 * (`Authorization: Sync <token>`) and can only send records that belong to their own branch.
 * Bodies are Extended JSON so ids and dates survive exactly.
 */
import crypto from 'node:crypto';
import express, { Router, type Request, type RequestHandler } from 'express';
import { Types } from 'mongoose';
import { env } from '../../config/env.js';
import { Branch, MpesaEvent, PaymentIntent, Sale, SyncConflict, SyncTombstone, Tenant, Till, Warehouse } from '../../models/index.js';
import { matchExpectedToReceived } from '../payments/mpesa.js';
import { AppError, badRequest, forbidden, unauthorized } from '../../lib/errors.js';
import { safeEqual, sha256 } from '../../lib/crypto.js';
import { runAsPlatform } from '../../lib/context.js';
import { logger } from '../../lib/logger.js';
import { afterTransferReplicated, applyRecord, EJSON, recomputeBalances, recordSyncConflict, toWire } from './apply.js';
import { STOCK_REPLICA_MODELS, specFor, type BranchScope } from './spec.js';

export const SYNC_PROTOCOL = 1;

/** Short fingerprint of ENCRYPTION_KEY: branches must use the same key as HQ to read synced secrets. */
export function keyFingerprint() {
  return crypto.createHash('sha256').update(env().ENCRYPTION_KEY).digest('hex').slice(0, 16);
}

const settleMs = () => Number(process.env.SYNC_SETTLE_MS ?? 5000);

declare module 'express-serve-static-core' {
  interface Request {
    syncBranch?: BranchScope;
  }
}

const syncAuth: RequestHandler = async (req, _res, next) => {
  if (env().DEPLOYMENT_MODE !== 'hq') throw new AppError(409, 'NOT_HQ', 'This server is not a head-office server');
  const h = req.get('authorization') ?? '';
  const token = h.startsWith('Sync ') ? h.slice(5).trim() : '';
  if (!token) throw unauthorized('Sync token required');
  const hash = sha256(token);
  const b = await Branch.findOne({ syncTokenHash: hash, hasServer: true }).select('+syncTokenHash').lean();
  if (!b || !safeEqual(hash, b.syncTokenHash ?? '')) throw unauthorized('Invalid sync token');
  if (!b.active) throw forbidden('This branch is deactivated');
  const [warehouses, tills] = await Promise.all([Warehouse.find({ branchId: b._id }, { _id: 1 }).lean(), Till.find({ branchId: b._id }, { _id: 1 }).lean()]);
  req.syncBranch = { branchId: String(b._id), code: b.code, warehouseIds: new Set(warehouses.map((w) => String(w._id))), tillIds: new Set(tills.map((t) => String(t._id))) };
  await Branch.updateOne({ _id: b._id }, { $set: { 'sync.lastSeenAt': new Date() } }, { timestamps: false });
  next();
};

/** Request bodies arrive as Extended JSON already parsed by express.json(); restore ids and dates. */
const readWire = <T>(body: unknown): T => EJSON.deserialize((body ?? {}) as any, { relaxed: true }) as T;
const send = (res: express.Response, body: unknown) => res.type('application/json').send(toWire(body));

export const hqSyncRoutes = Router();
// This router is mounted at /sync before user authentication so branch-to-HQ
// protocol requests can use their Sync token. Only guard the protocol paths;
// other /sync routes (such as the cashier's status indicator) must continue to
// the authenticated sync settings router instead of failing with NOT_HQ.
hqSyncRoutes.use((req, res, next) => {
  const protocolRoutes = new Set(['GET /hello', 'POST /push', 'GET /pull', 'GET /mpesa-relay', 'GET /tombstones', 'POST /report', 'POST /mpesa-claim', 'POST /mpesa-priority']);
  if (!protocolRoutes.has(`${req.method} ${req.path}`)) return next();
  return syncAuth(req, res, next);
});

/** First contact and every run: the business record, this branch, and the encryption key fingerprint. */
hqSyncRoutes.get('/hello', async (req, res) => {
  const b = req.syncBranch!;
  const business = await runAsPlatform(() => Tenant.collection.findOne({ _id: req.tenant!._id }));
  // The branch's Counter collection is local. Seed its active receipt series from sales already received by HQ.
  const escapedCode = b.code.toUpperCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const prefix = `RCP-${b.code.toUpperCase()}-`;
  const [latestSeriesSale, latestLegacySale] = await Promise.all([
    Sale.collection.find({
      tenantId: req.tenant!._id,
      branchId: new Types.ObjectId(b.branchId),
      number: { $regex: `^RCP-${escapedCode}-S[0-9]{6}-[0-9]+$` },
    }, { projection: { number: 1 } }).sort({ number: -1 }).limit(1).next(),
    Sale.collection.find({
    tenantId: req.tenant!._id,
    branchId: new Types.ObjectId(b.branchId),
    number: { $regex: `^RCP-${escapedCode}-[0-9]+$` },
    }, { projection: { number: 1 } }).sort({ number: -1 }).limit(1).next(),
  ]);
  const seriesMatch = /-S([0-9]{6})-([0-9]+)$/.exec(latestSeriesSale?.number ?? '');
  const saleSeries = seriesMatch ? Number(seriesMatch[1]) : 0;
  const saleSequence = seriesMatch ? Number(seriesMatch[2]) : Number(String(latestLegacySale?.number ?? '').slice(prefix.length)) || 0;
  send(res, { protocol: SYNC_PROTOCOL, business, branch: { id: new Types.ObjectId(b.branchId), code: b.code }, sequenceHighWater: { sale: { series: saleSeries, sequence: saleSequence } }, keyFingerprint: keyFingerprint(), serverTime: new Date() });
});

/** Branch -> HQ: a page of one collection. */
hqSyncRoutes.post('/push', async (req, res) => {
  const b = req.syncBranch!;
  const body = readWire<{ collection: string; docs: any[] }>(req.body);
  const spec = specFor(body.collection);
  if (!spec || spec.dir === 'down') throw badRequest(`${body.collection} is not accepted from branches`);
  if (!Array.isArray(body.docs) || body.docs.length > 500) throw badRequest('Send 1-500 records per request');
  const tenantId = String(req.tenant!._id);
  const results: { id: string; outcome: string; reason?: string; canonicalNumber?: string; originalNumber?: string; updatedAt?: Date }[] = [];
  const parties: { type: 'customer' | 'supplier'; id: string }[] = [];
  for (const doc of body.docs) {
    if (String(doc.tenantId) !== tenantId) {
      const reason = 'Record belongs to a different business; it was rejected.';
      results.push({ id: String(doc._id), outcome: 'rejected_business', reason });
      await recordSyncConflict({ side: 'hq', branchCode: b.code, collectionName: body.collection, docId: doc._id, reason });
      continue;
    }
    if (spec.owner && !spec.owner(doc, b)) {
      const reason = `Record is outside branch ${b.code}'s ownership; it was rejected.`;
      results.push({ id: String(doc._id), outcome: 'rejected_not_owner', reason });
      await recordSyncConflict({ side: 'hq', branchCode: b.code, collectionName: body.collection, docId: doc._id, reason });
      continue;
    }
    if (body.collection === 'paymentintents' && doc.status !== 'succeeded') {
      const here = await spec.model.collection.findOne({ _id: doc._id }, { projection: { status: 1 } });
      if (here?.status === 'succeeded') {
        // Confirmed here (e.g. the Till payment arrived at head office): keep it, and make it the newest so it syncs down.
        await spec.model.collection.updateOne({ _id: doc._id }, { $set: { updatedAt: new Date() } });
        results.push({ id: String(doc._id), outcome: 'kept_confirmed' });
        continue;
      }
    }
    const r = await applyRecord(spec, doc, 'hq', b.code);
    results.push({
      id: String(doc._id), outcome: r.outcome,
      ...(r.reason ? { reason: r.reason } : {}),
      ...(r.canonicalNumber ? { canonicalNumber: r.canonicalNumber, originalNumber: r.originalNumber, updatedAt: r.updatedAt } : {}),
    });
    if (r.outcome !== 'applied') continue;
    if (body.collection === 'stocktransfers') await afterTransferReplicated(r.previous, doc);
    if (body.collection === 'ledgerentries') parties.push({ type: doc.partyType, id: String(doc.partyId) });
    if (body.collection === 'customers') parties.push({ type: 'customer', id: String(doc._id) });
    if (body.collection === 'paymentintents' && doc.awaiting === 'expected' && doc.status === 'pending') {
      const intent = await PaymentIntent.findById(doc._id);
      if (intent) await matchExpectedToReceived(intent).catch(() => false);
    }
  }
  if (parties.length) await recomputeBalances(parties);
  await Branch.updateOne({ _id: b.branchId }, { $set: { 'sync.lastPushAt': new Date() } }, { timestamps: false });
  send(res, { results });
});

/**
 * Fast path for an active M-Pesa checkout. It copies only the branch's pending M-Pesa intents to HQ,
 * immediately matches any payment HQ has already received, then returns the latest state of those intents.
 * The regular sync round still handles the rest of the branch data on its normal schedule.
 */
hqSyncRoutes.post('/mpesa-priority', express.json(), async (req: Request, res) => {
  const b = req.syncBranch!;
  const body = readWire<{ intents?: any[] }>(req.body);
  const intents = Array.isArray(body.intents) ? body.intents : [];
  if (intents.length > 100) throw badRequest('Send no more than 100 active M-Pesa payments');
  const spec = specFor('paymentintents')!;
  const ids: Types.ObjectId[] = [];

  for (const doc of intents) {
    if (!doc?._id || !Types.ObjectId.isValid(doc._id)) throw badRequest('Invalid M-Pesa payment id');
    if (String(doc.tenantId) !== String(req.tenant!._id)) throw forbidden('Payment belongs to another business');
    if (!['stk', 'c2b'].includes(doc.source) || doc.status !== 'pending') throw badRequest('Only pending M-Pesa payments can use the priority sync');
    if (spec.owner && !spec.owner(doc, b)) throw forbidden('Payment belongs to another branch');
    const id = new Types.ObjectId(doc._id);
    ids.push(id);

    const here = await PaymentIntent.collection.findOne({ _id: id }, { projection: { status: 1 } });
    if (here?.status === 'succeeded') {
      // Do not let a pending branch copy replace a payment that HQ has already confirmed.
      await PaymentIntent.collection.updateOne({ _id: id }, { $set: { updatedAt: new Date() } });
      continue;
    }
    await applyRecord(spec, doc, 'hq', b.code);
    if (doc.awaiting === 'expected') {
      const expected = await PaymentIntent.findById(id);
      if (expected) await matchExpectedToReceived(expected).catch(() => false);
    }
  }

  const scope = spec.downFilter?.(b) ?? { branchId: new Types.ObjectId(b.branchId) };
  const docs = ids.length
    ? await PaymentIntent.collection.find({ $and: [{ _id: { $in: ids } }, { tenantId: req.tenant!._id }, scope] }).toArray()
    : [];
  send(res, { docs });
});

/** HQ -> branch: the next page of one collection after the branch's cursor. */
hqSyncRoutes.get('/pull', async (req, res) => {
  const b = req.syncBranch!;
  const collection = String(req.query.collection ?? '');
  const seed = req.query.seed === 'own';
  const spec = specFor(collection);
  const replica = STOCK_REPLICA_MODELS.find((m) => m.collection.collectionName === collection);
  if (!spec || (spec.dir === 'up' && !replica)) throw badRequest(`${collection} is not sent to branches`);
  const t = req.query.t ? new Date(String(req.query.t)) : new Date(0);
  const id = req.query.id ? new Types.ObjectId(String(req.query.id)) : null;
  const limit = Math.min(Number(req.query.limit ?? 300), 1000);
  const f = spec.field;
  const own = [...b.warehouseIds].map((x) => new Types.ObjectId(x));
  // Records younger than the settle window may still belong to an open transaction; they go next time.
  const conditions: Record<string, unknown>[] = [
    collection === 'tenants' ? { _id: req.tenant!._id } : { tenantId: req.tenant!._id },
    { [f]: { $lte: new Date(Date.now() - settleMs()) } },
    id ? { $or: [{ [f]: { $gt: t } }, { [f]: t, _id: { $gt: id } }] } : { [f]: { $gte: t } },
  ];
  if (replica) conditions.push({ warehouseId: seed ? { $in: own } : { $nin: own } });
  else if (spec.downFilter) conditions.push(spec.downFilter(b));
  const filter = { $and: conditions };
  // Branch sync token hashes never leave head office.
  const projection = collection === 'branches' ? { syncTokenHash: 0 } : undefined;
  const docs = await spec.model.collection.find(filter, { projection }).sort({ [f]: 1, _id: 1 }).limit(limit).toArray();
  const last = docs.at(-1);
  await Branch.updateOne({ _id: b.branchId }, { $set: { 'sync.lastPullAt': new Date() } }, { timestamps: false });
  send(res, { docs, next: last ? { t: last[f], id: last._id } : null, more: docs.length === limit });
});

/**
 * A branch cashier uses a Paybill/Till payment head office received with no branch (found by its code): it becomes
 * that branch's, atomically, unless another branch took it first or it was already used.
 */
hqSyncRoutes.post('/mpesa-claim', express.json(), async (req: Request, res) => {
  const branchId = new Types.ObjectId(req.syncBranch!.branchId);
  const receipt = String(req.body?.receipt ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9]{8,12}$/.test(receipt)) throw badRequest('M-Pesa codes are 8-12 letters and digits');
  const claimed = await PaymentIntent.findOneAndUpdate(
    { provider: 'mpesa', receiptNumber: receipt, status: 'succeeded', $or: [{ branchId: null }, { branchId }], $expr: { $lt: [{ $ifNull: ['$allocatedCents', 0] }, '$paidAmountCents'] } },
    { $set: { branchId } },
    { new: true },
  );
  if (claimed) {
    send(res, { doc: await PaymentIntent.collection.findOne({ _id: claimed._id }) });
    return;
  }
  const i = await PaymentIntent.findOne({ provider: 'mpesa', receiptNumber: receipt }).lean();
  const reason = !i ? 'not_found'
    : i.status !== 'succeeded' ? `M-Pesa ${receipt} is ${i.status}`
      : (i.allocatedCents ?? 0) >= (i.paidAmountCents ?? 0) ? `M-Pesa ${receipt} was already used${i.allocatedTo?.number ? ` for ${i.allocatedTo.number}` : ''}`
        : `M-Pesa ${receipt} was already used at another branch`;
  send(res, { doc: null, reason });
});

/**
 * M-Pesa results Safaricom sent to HQ for requests a branch made (STK prompts, receipt checks, payouts):
 * HQ did not recognise them, so the branch processes them itself. Events a branch logged while processing
 * relayed results (ip "hq-relay") come back up by sync and are never relayed again.
 */
hqSyncRoutes.get('/mpesa-relay', async (req, res) => {
  const t = req.query.t ? new Date(String(req.query.t)) : new Date(Date.now() - 24 * 3600_000);
  const docs = await MpesaEvent.find({ kind: { $in: ['stk_callback', 'txn_status', 'b2c_result'] }, outcome: { $in: ['unknown_checkout_request', 'unknown_request', 'unknown_payout'] }, ip: { $ne: 'hq-relay' }, at: { $gt: t } }).sort({ at: 1 }).limit(500).lean();
  send(res, { docs: docs.map((d) => ({ kind: d.kind, payload: d.payload, at: d.at })), next: docs.at(-1)?.at ?? null });
});

/** Deletions to mirror (e.g. a removed customer price). */
hqSyncRoutes.get('/tombstones', async (req, res) => {
  const t = req.query.t ? new Date(String(req.query.t)) : new Date(0);
  const docs = await SyncTombstone.find({ at: { $gt: t, $lte: new Date(Date.now() - settleMs()) } }).sort({ at: 1 }).limit(1000).lean();
  send(res, { docs, next: docs.at(-1)?.at ?? null });
});

/** Branch health, shown at head office. */
hqSyncRoutes.post('/report', express.json(), async (req: Request, res) => {
  const b = req.syncBranch!;
  const body = req.body ?? {};
  // Old branch versions uploaded read-only HQ copies (shared payments and other-branch stock). Resolve only
  // ownership alerts for records that HQ still has and confirms belong elsewhere. Missing or branch-owned
  // records remain visible for deliberate repair.
  try {
    const ownershipReason = `Record is outside branch ${b.code}'s ownership; it was rejected.`;
    const ownershipConflicts = await SyncConflict.find({
      side: 'hq', branchCode: b.code, resolved: false, reason: ownershipReason,
    }, { collectionName: 1, docId: 1 }).sort({ at: 1 }).limit(2000).lean();
    const conflictsByCollection = new Map<string, Types.ObjectId[]>();
    for (const conflict of ownershipConflicts) {
      if (!conflict.docId) continue;
      const ids = conflictsByCollection.get(conflict.collectionName) ?? [];
      if (!ids.some((id) => id.equals(conflict.docId!))) ids.push(conflict.docId);
      conflictsByCollection.set(conflict.collectionName, ids);
    }
    for (const [collectionName, ids] of conflictsByCollection) {
      const spec = specFor(collectionName);
      if (!spec?.owner) continue;
      const docs = await spec.model.collection.find({ _id: { $in: ids }, tenantId: req.tenant!._id }).toArray();
      const authoritativeForeignIds = docs.filter((doc) => !spec.owner!(doc, b)).map((doc) => doc._id);
      if (authoritativeForeignIds.length) {
        await SyncConflict.updateMany({
          side: 'hq', branchCode: b.code, collectionName, resolved: false,
          reason: ownershipReason, docId: { $in: authoritativeForeignIds },
        }, { $set: { resolved: true } });
      }
    }
  } catch (err) {
    logger.warn({ err, branchCode: b.code }, 'Could not reconcile old branch ownership alerts during sync report');
  }
  const attentionCount = await SyncConflict.countDocuments({ side: 'hq', branchCode: b.code, resolved: false });
  const pendingUp = Math.max(Number(body.pendingUp) || 0, attentionCount);
  const lastError = body.lastError ? String(body.lastError).slice(0, 300) : attentionCount ? `${attentionCount} record${attentionCount === 1 ? '' : 's'} need sync attention.` : '';
  await Branch.updateOne({ _id: b.branchId }, { $set: { 'sync.pendingUp': pendingUp, 'sync.lastError': lastError, 'sync.serverVersion': String(body.version ?? '').slice(0, 40) } }, { timestamps: false });
  send(res, { ok: true, attentionCount, pendingUp });
});

/** Records a deletion of a replicated record so branches remove it too. */
export async function recordTombstone(collectionName: string, docId: Types.ObjectId | string) {
  if (env().DEPLOYMENT_MODE !== 'hq') return;
  await SyncTombstone.create({ collectionName, docId });
}

