import { Counter } from '../models/index.js';
import { env } from '../config/env.js';

/**
 * Sequential, gap-tolerant document number; runs inside the caller's transaction. Branch servers number independently,
 * so their numbers carry the branch code. Sale series can be reset without reusing an old receipt number.
 */
export async function nextNumber(key: string, prefix: string, pad = 6): Promise<string> {
  const c = await Counter.findOneAndUpdate({ key }, { $inc: { seq: 1 } }, { upsert: true, new: true });
  const e = env();
  const branch = e.DEPLOYMENT_MODE === 'branch' && e.BRANCH_CODE ? `${e.BRANCH_CODE.toUpperCase()}-` : '';
  const series = key === 'sale' && (c!.generation ?? 0) > 0 ? `S${String(c!.generation).padStart(6, '0')}-` : '';
  return `${prefix}-${branch}${series}${String(c!.seq).padStart(pad, '0')}`;
}
