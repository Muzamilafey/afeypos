import { randomInt } from 'node:crypto';
import { Counter } from '../models/index.js';
import { env } from '../config/env.js';

const DEFAULT_DOCUMENT_TIME_ZONE = 'Africa/Nairobi';

/** The year used in customer-facing document numbers, in the business timezone. */
export function documentYear(at = new Date(), timezone = DEFAULT_DOCUMENT_TIME_ZONE): number {
  const year = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric' }).format(at);
  return Number(year);
}

export function documentCounterKey(key: string, year = documentYear()): string {
  return `document:${key}:${year}`;
}

/**
 * Number a persisted business document as PREFIX/sequence/year/random.
 * The sequence is atomic within this database and document type/year; the random suffix gives independently
 * numbered offline branches a very low collision chance while their records are waiting to sync.
 */
export async function nextDocumentNumber(key: string, prefix: string, at = new Date(), timezone = DEFAULT_DOCUMENT_TIME_ZONE): Promise<string> {
  const year = documentYear(at, timezone);
  const counterKey = documentCounterKey(key, year);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const counter = await Counter.findOneAndUpdate({ key: counterKey }, { $inc: { seq: 1 } }, { upsert: true, new: true }).catch((err: any) => {
      // Two app workers may both create this year's counter on the first document. The losing upsert retries
      // against the unique tenant/key index and receives the next sequence instead of failing the document.
      if (err?.code === 11000) return null;
      throw err;
    });
    if (counter) return `${prefix.toUpperCase()}/${counter.seq}/${year}/${randomInt(100_000, 1_000_000)}`;
  }
  throw new Error(`Could not allocate a document number for ${prefix} in ${year}`);
}

/** Sequential identifier for non-document records such as customer, supplier, and employee codes. */
export async function nextNumber(key: string, prefix: string, pad = 6): Promise<string> {
  const c = await Counter.findOneAndUpdate({ key }, { $inc: { seq: 1 } }, { upsert: true, new: true });
  const e = env();
  const branch = e.DEPLOYMENT_MODE === 'branch' && e.BRANCH_CODE ? `${e.BRANCH_CODE.toUpperCase()}-` : '';
  const series = key === 'sale' && (c!.generation ?? 0) > 0 ? `S${String(c!.generation).padStart(6, '0')}-` : '';
  return `${prefix}-${branch}${series}${String(c!.seq).padStart(pad, '0')}`;
}
