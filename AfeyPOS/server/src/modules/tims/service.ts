/** Independent TIMS sales/credit-note queue. It never calls OSCU, VSCU or DigiTax. */
import { Types } from 'mongoose';
import { Counter, IntegrationConfig, Job, Product, Sale, SaleReturn } from '../../models/index.js';
import { enqueue, registerJob } from '../../jobs/queue.js';
import { IntegrationError } from '../../integrations/http.js';
import { FISCAL_OPEN, statusForError, type FiscalStatus } from '../../integrations/fiscal/adapter.js';
import { configsForTill } from '../integrations/configs.js';
import { logFiscal, recordHealth, withDeviceLock } from '../etims/fiscal.js';
import { EtrProgramTimsAdapter } from '../../integrations/tims/etrProgram.js';
import { serializeTimsCreditNote, serializeTimsSale } from '../../integrations/tims/serializer.js';

const LEASE_MS = 150_000;
const CLAIMABLE: FiscalStatus[] = ['pending', 'processing', 'awaiting_confirmation', 'device_disconnected'];
type Cfg = InstanceType<typeof IntegrationConfig>;

function timsModel(kind: 'sale' | 'return') {
  return (kind === 'sale' ? Sale : SaleReturn) as unknown as typeof Sale;
}

/** New TIMS integrations plus old ETR configurations kept for historical compatibility. */
export async function timsDevicesForTill(branchId?: Types.ObjectId | null, tillId?: Types.ObjectId | string | null) {
  const [tims, legacyEtims] = await Promise.all([
    configsForTill('tims', branchId, tillId),
    configsForTill('etims', branchId, tillId),
  ]);
  const rows = [...tims, ...legacyEtims.filter((c) => c.provider === 'etr')];
  const seen = new Set<string>();
  return rows.filter((c) => !seen.has(String(c._id)) && seen.add(String(c._id)));
}

async function nextInvoiceNo(configId: Types.ObjectId) {
  const c = await Counter.findOneAndUpdate({ key: `tims:invoice:${configId}` }, { $inc: { seq: 1 } }, { upsert: true, new: true });
  return c!.seq;
}

function hasTimsAdapterDocumentation(_cfg: Cfg) {
  // A settings checkbox or simulator cannot prove that a KRA-approved vendor protocol exists.
  // This build deliberately has no production TIMS transport until that SDK/API is implemented.
  return false;
}

export async function queueSaleForTims(saleId: Types.ObjectId, branchId: Types.ObjectId, caps: { modules: readonly string[] }, opts: { tillId?: Types.ObjectId | null; configId?: Types.ObjectId | null } = {}) {
  if (!caps.modules.includes('etims')) return;
  const sale = await Sale.findById(saleId, { lines: 1 }).lean();
  const productIds = (sale?.lines ?? []).map((line: any) => line.productId).filter(Boolean);
  if (!productIds.length || !(await Product.exists({ _id: { $in: productIds }, 'fiscal.doNotSend': { $ne: true }, 'etims.doNotSend': { $ne: true } }))) return;
  const allowed = await timsDevicesForTill(branchId, opts.tillId);
  const cfg = opts.configId ? allowed.find((c) => String(c._id) === String(opts.configId)) : allowed.find((c) => c.isDefault) ?? allowed[0];
  if (!cfg) return;
  const invoiceNo = await nextInvoiceNo(cfg._id);
  await Sale.updateOne({ _id: saleId }, { $set: { tims: { status: 'pending', configId: cfg._id, invcNo: invoiceNo, attempts: 0, statusChangedAt: new Date(), simulated: cfg.settings?.connection === 'simulator' } } });
  await enqueue('tims.submit', { kind: 'sale', id: String(saleId) }, { maxAttempts: 60, dedupeKey: `tims:sale:${saleId}` });
}

export async function queueReturnForTims(returnId: Types.ObjectId, sale: { _id: Types.ObjectId; branchId: Types.ObjectId; tims?: { invcNo?: number | null; configId?: Types.ObjectId | null } | null }, caps: { modules: readonly string[] }) {
  if (!caps.modules.includes('etims') || !sale.tims?.invcNo || !sale.tims?.configId) return;
  const ret = await SaleReturn.findById(returnId, { lines: 1 }).lean();
  const productIds = (ret?.lines ?? []).map((line: any) => line.productId).filter(Boolean);
  if (!productIds.length || !(await Product.exists({ _id: { $in: productIds }, 'fiscal.doNotSend': { $ne: true }, 'etims.doNotSend': { $ne: true } }))) return;
  const cfg = await IntegrationConfig.findById(sale.tims.configId);
  if (!cfg || (cfg.kind !== 'tims' && !(cfg.kind === 'etims' && cfg.provider === 'etr'))) return;
  const invoiceNo = await nextInvoiceNo(cfg._id);
  await SaleReturn.updateOne({ _id: returnId }, { $set: { tims: { status: 'pending', configId: cfg._id, invcNo: invoiceNo, attempts: 0, statusChangedAt: new Date() } } });
  await enqueue('tims.submit', { kind: 'return', id: String(returnId) }, { maxAttempts: 60, dedupeKey: `tims:return:${returnId}` });
}

function signedSet(sig: any, cfg: Cfg) {
  return {
    'tims.status': 'signed', 'tims.cuInvoiceNo': sig.cuInvoiceNo, 'tims.cuSerial': sig.cuSerial || cfg.settings?.cuSerial,
    'tims.rcptSign': sig.rcptSign, 'tims.qrUrl': sig.qrUrl ?? '', 'tims.fiscalDateTime': sig.sdcDateTime,
    'tims.rcptNo': sig.curRcptNo, 'tims.intrlData': sig.intrlData,
    'tims.signedAt': new Date(), 'tims.via': 'device', 'tims.simulated': cfg.settings?.connection === 'simulator',
    'tims.statusChangedAt': new Date(),
  };
}

function requireCuSignature(sig: any) {
  if (!sig?.cuInvoiceNo || !sig?.cuSerial) {
    throw new IntegrationError('The control unit did not return both its CU invoice number and serial number. The receipt was not marked fiscalized.', 502, sig, false);
  }
  return sig;
}

registerJob('tims.submit', async ({ kind, id }: { kind: 'sale' | 'return'; id: string }) => {
  const model = timsModel(kind);
  const doc: any = await model.findById(id).lean();
  if (!doc?.tims || !FISCAL_OPEN.includes(doc.tims.status)) return;
  const cfg: Cfg | null = doc.tims.configId ? await IntegrationConfig.findById(doc.tims.configId) : null;
  if (!cfg) {
    await model.updateOne({ _id: id }, { $set: { 'tims.status': 'failed', 'tims.error': 'The original TIMS control-unit configuration is unavailable.', 'tims.statusChangedAt': new Date() }, $unset: { 'tims.claimUntil': 1 } });
    return;
  }
  const now = new Date();
  const before: any = await model.findOneAndUpdate(
    { _id: id, 'tims.status': { $in: CLAIMABLE }, $or: [{ 'tims.claimUntil': null }, { 'tims.claimUntil': { $lt: now } }] },
    { $set: { 'tims.status': 'processing', 'tims.claimUntil': new Date(now.getTime() + LEASE_MS), 'tims.lastAttemptAt': now } },
    { new: false, projection: { tims: 1 } },
  ).lean();
  if (!before) return;
  const previous = before.tims.status as FiscalStatus;
  const invoiceNo = Number(doc.tims.invcNo);
  const ref = { kind, id: doc._id, number: doc.number, invcNo: invoiceNo, branchId: doc.branchId, attempt: Number(doc.tims.attempts ?? 0) + 1 };
  const settle = (set: Record<string, unknown>, inc = true) => model.updateOne({ _id: id }, { $set: { 'tims.statusChangedAt': new Date(), ...set }, $unset: { 'tims.claimUntil': 1 }, ...(inc ? { $inc: { 'tims.attempts': 1 } } : {}) });
  let entered = false;
  try {
    if (kind === 'return') {
      const original: any = await Sale.findById(doc.saleId, { tims: 1 }).lean();
      if (original?.tims?.status !== 'signed') {
        const message = 'Waiting for the original TIMS invoice to be signed before submitting its credit note.';
        await settle({ 'tims.status': 'awaiting_confirmation', 'tims.error': message }, false);
        return;
      }
    }
    if (!hasTimsAdapterDocumentation(cfg)) {
      const message = 'Awaiting the manufacturer TIMS control-unit API/SDK and KRA approval evidence. No request was sent.';
      await settle({ 'tims.status': 'failed', 'tims.error': message }, false);
      await logFiscal({ cfg, system: 'tims', operation: kind === 'sale' ? 'invoice' : 'credit_note', doc: ref, outcome: 'failed', ok: false, error: message });
      return;
    }
    const adapter = new EtrProgramTimsAdapter(cfg);
    const payload = kind === 'sale'
      ? await serializeTimsSale(doc, invoiceNo)
      : await serializeTimsCreditNote(doc, invoiceNo, await Sale.findById(doc.saleId).lean());
    await withDeviceLock(cfg._id, LEASE_MS, async () => {
      entered = true;
      const maybeSent = previous === 'awaiting_confirmation' || previous === 'processing';
      const manuallyConfirmedNotSent = Boolean(doc.tims.resendConfirmedBy);
      if (maybeSent && !manuallyConfirmedNotSent) {
        const caps = adapter.getCapabilities();
        if (caps.transactionStatus) {
          const status = await adapter.getTransactionStatus(payload);
          if (status.found) {
            await settle(signedSet(requireCuSignature(status.signature), cfg));
            await logFiscal({ cfg, system: 'tims', operation: 'status_query', doc: ref, outcome: 'signed', ok: true, response: status.signature });
            return;
          }
        } else if (!caps.safeResend) {
          const message = 'The TIMS control unit cannot look up this invoice. Check its journal and reconcile it before any resend.';
          await settle({ 'tims.status': 'requires_reconciliation', 'tims.error': message }, false);
          await logFiscal({ cfg, system: 'tims', operation: 'reconcile', doc: ref, outcome: 'requires_reconciliation', ok: false, error: message });
          return;
        }
      }
      if (manuallyConfirmedNotSent) await model.updateOne({ _id: id }, { $unset: { 'tims.resendConfirmedBy': 1 } });
      try {
        const sig = kind === 'sale' ? await adapter.submitInvoice(payload) : await adapter.submitCreditNote(payload);
        await model.updateOne({ _id: id }, { $set: signedSet(requireCuSignature(sig), cfg), $inc: { 'tims.attempts': 1 }, $unset: { 'tims.error': 1, 'tims.claimUntil': 1, 'tims.resendConfirmedBy': 1 } });
        await logFiscal({ cfg, system: 'tims', operation: kind === 'sale' ? 'invoice' : 'credit_note', doc: ref, outcome: 'signed', ok: true, request: payload, response: sig });
        await recordHealth(cfg._id, true, 'TIMS control unit returned a CU invoice number');
      } catch (err: any) {
        const { status, retry } = statusForError(err);
        const message = String(err?.message ?? err).slice(0, 300);
        await settle({ 'tims.status': status, 'tims.error': message });
        await logFiscal({ cfg, system: 'tims', operation: kind === 'sale' ? 'invoice' : 'credit_note', doc: ref, outcome: status, ok: false, error: message, request: payload, response: err?.body });
        if (status === 'device_disconnected') await recordHealth(cfg._id, false, message);
        if (retry) throw err;
      }
    });
  } catch (err: any) {
    const { status, retry } = statusForError(err);
    const next = status === 'pending' && entered ? 'awaiting_confirmation' : status;
    const message = String(err?.message ?? err).slice(0, 300);
    await model.updateOne({ _id: id, 'tims.status': 'processing' }, { $set: { 'tims.status': next, 'tims.error': message, 'tims.statusChangedAt': new Date() }, $unset: { 'tims.claimUntil': 1 } });
    await logFiscal({ cfg, system: 'tims', operation: kind === 'sale' ? 'invoice' : 'credit_note', doc: ref, outcome: next, ok: false, error: message });
    if (retry) throw err;
  }
});

export async function sweepTimsQueue(now = new Date()) {
  let queued = 0;
  const bucket = Math.floor(now.getTime() / (10 * 60_000));
  for (const kind of ['sale', 'return'] as const) {
    const model = timsModel(kind);
    const open: any[] = await model.find({ 'tims.status': { $in: FISCAL_OPEN }, $or: [{ 'tims.claimUntil': null }, { 'tims.claimUntil': { $lt: now } }] }, { _id: 1 }).limit(500).lean();
    for (const d of open) {
      if (await Job.exists({ type: 'tims.submit', 'payload.id': String(d._id), status: { $in: ['queued', 'running'] } })) continue;
      await enqueue('tims.submit', { kind, id: String(d._id) }, { maxAttempts: 60, dedupeKey: `tims:${kind}:${d._id}:sweep:${bucket}` });
      queued++;
    }
  }
  return queued;
}

export async function hurryTimsQueue() {
  await Job.updateMany({ type: 'tims.submit', status: 'queued' }, { $set: { runAt: new Date() } });
}

export async function retryTimsDocument(kind: 'sale' | 'return', id: Types.ObjectId) {
  const model = timsModel(kind);
  const doc: any = await model.findById(id).lean();
  if (!doc?.tims) throw new IntegrationError('No TIMS fiscal record exists for this document.', 404, undefined, false);
  if (doc.tims.status === 'signed') throw new IntegrationError('This TIMS invoice is already fiscalized.', 409, undefined, false);
  if (doc.tims.status === 'requires_reconciliation' || doc.tims.status === 'awaiting_confirmation') throw new IntegrationError('This TIMS invoice may already have been recorded. Reconcile its control-unit status before retrying.', 409, undefined, false);
  await model.updateOne({ _id: id }, { $set: { 'tims.status': 'pending', 'tims.statusChangedAt': new Date() }, $unset: { 'tims.error': 1 } });
  await enqueue('tims.submit', { kind, id: String(id) }, { maxAttempts: 60, dedupeKey: `tims:${kind}:${id}:manual:${Date.now()}` });
}
