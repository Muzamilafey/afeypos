/** Applies replicated records on either side: newest wins, plus the few side effects replication needs. */
import { BSON } from 'mongodb';
import { Types } from 'mongoose';
import { Customer, LedgerEntry, Supplier, SyncConflict } from '../../models/index.js';
import { nextDailyDocumentNumber, nextDocumentNumber } from '../../lib/numbering.js';
import { adjustInTransit } from '../inventory/stock.js';
import { ownsWarehouse } from './ownership.js';
import type { SyncSpec } from './spec.js';

export const EJSON = BSON.EJSON;
export const toWire = (v: unknown) => EJSON.stringify(v, { relaxed: false });
export const fromWire = <T = any>(text: string): T => EJSON.parse(text, { relaxed: true }) as T;

export type ApplyOutcome = 'applied' | 'unchanged' | 'stale' | 'renumbered' | 'conflict';

export async function recordSyncConflict(input: { side: 'hq' | 'branch'; branchCode?: string; collectionName: string; docId?: unknown; reason: string }) {
  await SyncConflict.updateOne(
    { side: input.side, branchCode: input.branchCode, collectionName: input.collectionName, docId: input.docId, resolved: false },
    { $setOnInsert: { ...input, at: new Date() } },
    { upsert: true },
  );
}

/** Allocate an HQ-owned unique number for a branch document whose local number already exists at HQ. */
async function replaceWithSyncNumber(spec: SyncSpec, doc: any, branchCode?: string) {
  const collectionName = spec.model.collection.collectionName;
  const kind = collectionName === 'sales' ? 'INV'
    : collectionName === 'salesdocuments' ? ({ quotation: 'QUO', sales_order: 'SO', delivery_note: 'DN' } as Record<string, string>)[String(doc.type)] ?? 'DOC'
      : ({ shifts: 'SHF', purchaseorders: 'PO', supplierquotations: 'RFQ', goodsreceipts: 'GRN', supplierreturns: 'SRN', salesreturns: 'CRN', stockadjustments: 'ADJ', stocktransfers: 'TRF', stocktakes: 'STK', expenses: 'EXP', onlineorders: 'WEB' } as Record<string, string>)[collectionName] ?? 'DOC';
  const branch = String(branchCode ?? 'BRANCH').toUpperCase().replace(/[^A-Z0-9_-]/g, '-').slice(0, 20);
  const key = `sync:${collectionName}:${branch}:${kind}`;
  const year = Number(/\/(\d{4})\/\d{6}$/.exec(String(doc.number))?.[1]) || new Date(doc.createdAt ?? Date.now()).getUTCFullYear();
  const at = collectionName === 'shifts' ? new Date(doc.openedAt ?? doc.createdAt ?? Date.now()) : new Date(Date.UTC(year, 0, 1, 12));

  // The document counter is atomic across branch requests. Keep its normal type/year format when repairing
  // the rare collision caused by two independent offline branch counters choosing the same random suffix.
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const number = collectionName === 'shifts'
      ? await nextDailyDocumentNumber(key, kind, branch, at)
      : await nextDocumentNumber(key, kind, at);
    if (await spec.model.collection.findOne({ tenantId: doc.tenantId, number }, { projection: { _id: 1 } })) continue;

    const adjustedAt = new Date(Math.max(Date.now(), new Date(doc.updatedAt ?? 0).getTime()) + 1);
    const repaired = {
      ...doc,
      number,
      syncOriginalNumber: String(doc.syncOriginalNumber ?? doc.number),
      syncNumberAdjustedAt: adjustedAt,
      updatedAt: adjustedAt,
    };
    try {
      await spec.model.collection.replaceOne({ _id: doc._id, tenantId: doc.tenantId }, repaired, { upsert: true });
      return {
        canonicalNumber: number,
        originalNumber: repaired.syncOriginalNumber,
        updatedAt: adjustedAt,
      };
    } catch (err: any) {
      const numberConflict = err?.keyPattern?.number === 1 || err?.keyValue?.number !== undefined;
      if (err?.code === 11000 && numberConflict) continue;
      throw err;
    }
  }
  throw new Error(`Could not allocate a unique sync number for ${collectionName} record ${String(doc._id)}`);
}

/**
 * Replaces the local copy if the incoming one is at least as new (by the spec's timestamp field).
 * Uses the native driver so the record is stored exactly as received (ids, dates, fields).
 */
export async function applyRecord(spec: SyncSpec, doc: any, side: 'hq' | 'branch', branchCode?: string): Promise<{ outcome: ApplyOutcome; previous?: any; reason?: string; canonicalNumber?: string; originalNumber?: string; updatedAt?: Date }> {
  const coll = spec.model.collection;
  const t = doc[spec.field] ?? new Date(0);
  const fiscalState = side === 'hq' && coll.collectionName === 'fiscaldevicestates';
  const fiscalKey = fiscalState ? { tenantId: doc.tenantId, configId: doc.configId, origin: doc.origin } : undefined;
  const previous = (fiscalKey ? await coll.findOne(fiscalKey) : null) ?? await coll.findOne({ _id: doc._id });
  if (previous && previous[spec.field] && previous[spec.field] > t) {
    await SyncConflict.updateMany({ side, branchCode, collectionName: coll.collectionName, docId: doc._id, resolved: false }, { $set: { resolved: true } });
    return {
      outcome: 'stale', previous,
      ...(side === 'hq' && ['sales', 'salesdocuments'].includes(coll.collectionName) && previous.syncOriginalNumber ? {
        canonicalNumber: previous.number, originalNumber: previous.syncOriginalNumber, updatedAt: previous.updatedAt,
      } : {}),
    };
  }
  try {
    const replaceFiscalState = async (existing: any) => {
      const next = { ...doc, _id: existing?._id ?? doc._id };
      // A fiscal device lease belongs to the server that currently owns the device. Do not replicate a
      // branch worker's lock into HQ while syncing its health state.
      if (existing) {
        for (const key of ['lockUntil', 'lockHolder']) {
          if (existing[key] === undefined) delete next[key];
          else next[key] = existing[key];
        }
      } else {
        delete next.lockUntil;
        delete next.lockHolder;
      }
      return coll.replaceOne({ _id: next._id }, next, { upsert: true });
    };
    let r;
    if (fiscalKey) {
      try {
        r = await replaceFiscalState(previous);
      } catch (err: any) {
        if (err?.code !== 11000) throw err;
        // Two initial health reports can race to create the same (config, origin) row.
        const raced = await coll.findOne(fiscalKey);
        if (!raced) throw err;
        if (raced[spec.field] && raced[spec.field] > t) {
          await SyncConflict.updateMany({ side, branchCode, collectionName: coll.collectionName, docId: doc._id, resolved: false }, { $set: { resolved: true } });
          return { outcome: 'stale', previous: raced };
        }
        r = await replaceFiscalState(raced);
      }
    } else {
      r = await coll.replaceOne({ _id: doc._id }, doc, { upsert: true }).catch(async (err: any) => {
      // Head-office data (e.g. units "pc", "kg") also created locally before the first download: same code, other id.
      // On a branch, head office's record is the real one, so the local copy gives way.
      if (side !== 'branch' || err?.code !== 11000 || !err.keyValue) throw err;
      await coll.deleteMany({ ...err.keyValue, _id: { $ne: doc._id } });
      return coll.replaceOne({ _id: doc._id }, doc, { upsert: true });
      });
    }
    const outcome = r.upsertedCount || r.modifiedCount ? 'applied' : 'unchanged';
    await SyncConflict.updateMany({ side, branchCode, collectionName: coll.collectionName, docId: doc._id, resolved: false }, { $set: { resolved: true } });
    return { outcome, previous };
  } catch (err: any) {
    let reason = String(err?.message ?? err).slice(0, 500);
    const numberConflict = err?.keyPattern?.number === 1 || err?.keyValue?.number !== undefined;
    if (side === 'hq' && numberConflict && err?.code === 11000) {
      const duplicate = await coll.findOne({ tenantId: doc.tenantId, number: doc.number });
      if (duplicate && String(duplicate._id) !== String(doc._id) && coll.collectionName === 'sales' && duplicate.clientRequestId && duplicate.clientRequestId === doc.clientRequestId) {
        await SyncConflict.updateMany({ side, branchCode, collectionName: coll.collectionName, docId: doc._id, resolved: false }, { $set: { resolved: true } });
        return { outcome: 'unchanged', previous: duplicate };
      }
      if (duplicate && String(duplicate._id) !== String(doc._id)) {
        try {
          const repaired = await replaceWithSyncNumber(spec, doc, branchCode);
          await SyncConflict.updateMany({ side, branchCode, collectionName: coll.collectionName, docId: doc._id, resolved: false }, { $set: { resolved: true } });
          return { outcome: 'renumbered', previous, ...repaired };
        } catch (repairError: any) {
          reason = `${coll.collectionName === 'sales' ? 'Receipt' : 'Document'} ${doc.number} conflicts with record ${duplicate._id}; automatic unique number assignment failed: ${String(repairError?.message ?? repairError).slice(0, 300)}`;
        }
      }
    }
    await recordSyncConflict({ side, branchCode, collectionName: coll.collectionName, docId: doc._id, reason: reason.slice(0, 500) });
    return { outcome: 'conflict', previous, reason: reason.slice(0, 500) };
  }
}

/**
 * A transfer replicated to the server that owns its destination: count the goods as in transit there when it
 * is dispatched (and undo that if it is cancelled). Receiving happens on that same server, which clears it.
 */
export async function afterTransferReplicated(previous: any, next: any) {
  if (!(await ownsWarehouse(next.toWarehouseId))) return;
  const was = previous?.status;
  const now = next.status;
  if (was !== 'in_transit' && now === 'in_transit') for (const l of next.lines ?? []) await adjustInTransit(l.productId, next.toWarehouseId, l.qty ?? 0);
  if (was === 'in_transit' && now === 'cancelled') for (const l of next.lines ?? []) await adjustInTransit(l.productId, next.toWarehouseId, -(l.qty ?? 0));
}

/** HQ: customer and supplier balances are the sum of their ledger, whichever servers posted the entries. */
export async function recomputeBalances(parties: { type: 'customer' | 'supplier'; id: string }[]) {
  const seen = new Set<string>();
  for (const p of parties) {
    const key = `${p.type}:${p.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const [row] = await LedgerEntry.aggregate([{ $match: { partyType: p.type, partyId: new Types.ObjectId(p.id) } }, { $group: { _id: null, total: { $sum: '$amountCents' } } }]);
    if (!row) continue; // never zero a balance that was not built from ledger entries
    const balance = row.total;
    const model = p.type === 'customer' ? Customer : Supplier;
    await (model as typeof Customer).updateOne({ _id: p.id, balanceCents: { $ne: balance } }, { $set: { balanceCents: balance } });
  }
}

/**
 * Branch: keep the local balance (and points) of a customer/supplier whose newer local ledger entries have not
 * reached HQ yet; HQ's figure would otherwise drop them until the next round trip.
 */
export async function mergePartyBalance(collection: 'customers' | 'suppliers', doc: any, previous: any, unsentSince: Date) {
  if (!previous) return doc;
  const pending = await LedgerEntry.exists({ partyType: collection === 'customers' ? 'customer' : 'supplier', partyId: doc._id, updatedAt: { $gt: unsentSince } });
  if (!pending) return doc;
  return { ...doc, balanceCents: previous.balanceCents, ...(collection === 'customers' ? { loyaltyPoints: previous.loyaltyPoints } : {}) };
}

