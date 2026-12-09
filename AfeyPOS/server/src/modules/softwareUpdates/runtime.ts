import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { AppError, forbidden, conflict } from '../../lib/errors.js';
import { runAsPlatform } from '../../lib/context.js';
import { IdempotencyRecord, Shift } from '../../models/index.js';
import { parse } from '../../http/validate.js';

const updateHoldFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../.update-serving');
let draining = fs.existsSync(updateHoldFile);
let activeWrites = 0;
let shutdownHandler: (() => Promise<void>) | null = null;

export function updateRuntimeMiddleware(): RequestHandler {
  return (req, res, next) => {
    if (req.path.startsWith('/internal/software-updates/')) return next();
    const write = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
    if (draining && write) {
      res.status(503).json({ error: { code: 'UPDATE_MAINTENANCE', message: 'Afey POS is preparing a safe update. Please wait a moment and retry.' } });
      return;
    }
    if (write) {
      activeWrites++;
      let released = false;
      const release = () => { if (!released) { released = true; activeWrites = Math.max(0, activeWrites - 1); } };
      res.once('finish', release);
      res.once('close', release);
    }
    next();
  };
}

export function setUpdateShutdownHandler(fn: () => Promise<void>) { shutdownHandler = fn; }

function localRequest(req: any) {
  const address = String(req.socket?.remoteAddress ?? '');
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function tokenMatches(input: string | undefined) {
  const expected = env().AFEY_UPDATE_SERVICE_TOKEN;
  if (!expected || !input) return false;
  const a = Buffer.from(input), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export const updateInternalRoutes = Router();
updateInternalRoutes.post('/internal/software-updates/control', async (req, res, next) => {
  try {
    if (!localRequest(req) || !tokenMatches(req.get('x-afey-update-token'))) throw forbidden();
    const body = parse(z.object({ operation: z.enum(['drain', 'status', 'shutdown', 'resume']) }).strict(), req.body);
    if (body.operation === 'status') {
      const [openShifts, activeSales] = await runAsPlatform(() => Promise.all([
        Shift.countDocuments({ status: 'open' }),
        IdempotencyRecord.countDocuments({ scope: 'sale', status: 'in_progress' }),
      ]));
      res.json({ draining, activeWrites, openShifts, activeSales });
      return;
    }
    if (body.operation === 'drain') {
      draining = true;
      res.json({ draining, activeWrites });
      return;
    }
    if (body.operation === 'resume') {
      draining = false;
      res.json({ draining, activeWrites });
      return;
    }
    if (!draining) throw conflict('The server has not entered update maintenance mode.');
    if (activeWrites > 0) throw conflict('A write request is still finishing; wait before stopping the server.', 'UPDATE_WRITES_ACTIVE', { activeWrites });
    if (!shutdownHandler) throw new AppError(503, 'UPDATE_SHUTDOWN_UNAVAILABLE', 'The server shutdown handler is not ready');
    res.status(202).json({ shutdown: 'scheduled' });
    setTimeout(() => { void shutdownHandler?.(); }, 100);
  } catch (err) { next(err); }
});
