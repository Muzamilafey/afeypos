import { Router } from 'express';
import { z } from 'zod';
import { requirePermission, requireRole } from '../../http/auth.js';
import { parse } from '../../http/validate.js';
import { AppError, badRequest, conflict, unprocessable } from '../../lib/errors.js';
import { audit } from '../../lib/audit.js';
import { SoftwareUpdatePreferences, SoftwareUpdateRun } from '../../models/index.js';
import { enqueue } from '../../jobs/queue.js';
import {
  canSafelyStart, checkForUpdate, initiateUpdate, preferences, publicRun, updateHistory, updateRunById, updateStatus, windowsUpdaterReady,
  type UpdateChannel,
} from './service.js';

const router = Router();
const VIEW = requirePermission('settings.manage');
const ADMIN = [VIEW, requireRole('tenant_owner', 'business_admin')];
const channels = ['commit', 'stable', 'beta'] as const;

router.get('/settings/software-updates', VIEW, async (_req, res) => {
  const [status, history] = await Promise.all([updateStatus(), updateHistory(30)]);
  res.json({ data: status, history });
});

router.get('/settings/software-updates/history', VIEW, async (_req, res) => {
  res.json({ data: await updateHistory(100) });
});

router.get('/settings/software-updates/runs/:id', VIEW, async (req, res) => {
  const id = String(req.params.id ?? '');
  if (!/^[a-f0-9-]{36}$/i.test(id)) throw badRequest('Invalid update run id');
  const data = await updateRunById(id);
  if (!data) throw new AppError(404, 'NOT_FOUND', 'Update run not found');
  res.json({ data });
});

router.post('/settings/software-updates/check', VIEW, async (req, res) => {
  const body = parse(z.object({ channel: z.enum(channels).optional() }), req.body ?? {});
  const channel = body.channel ?? (await preferences()).channel as UpdateChannel;
  try {
    const release = await checkForUpdate(channel);
    await audit(req, { action: 'software_update.checked', entity: 'SoftwareUpdate', details: { channel, available: Boolean(release), version: release?.version ?? null, commit: release?.commit ?? null } });
    res.json({ data: await updateStatus() });
  } catch (err: any) {
    await audit(req, { action: 'software_update.check_failed', entity: 'SoftwareUpdate', details: { channel, reason: String(err?.message ?? 'GitHub unavailable').slice(0, 200) } });
    throw new AppError(502, 'UPDATE_CHECK_FAILED', `Could not check Afey POS on GitHub: ${String(err?.message ?? 'GitHub is unavailable').slice(0, 240)}`);
  }
});

router.patch('/settings/software-updates/preferences', ...ADMIN, async (req, res) => {
  const body = parse(z.object({
    channel: z.enum(channels).optional(), automatic: z.boolean().optional(),
    maintenanceStart: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional(),
  }).strict(), req.body);
  if (body.automatic) {
    const status = await updateStatus();
    if (!status.updaterInstalled) throw unprocessable('Automatic updates are available only after the Windows updater is installed by the Administrator installer.', 'UPDATER_NOT_INSTALLED');
  }
  await SoftwareUpdatePreferences.findOneAndUpdate({}, { $set: { ...body, commitUpdatesDefaulted: true } }, { upsert: true, new: true });
  await audit(req, { action: 'software_update.preferences_changed', entity: 'SoftwareUpdatePreferences', details: body });
  res.json({ data: await updateStatus() });
});

router.post('/settings/software-updates/remind', ...ADMIN, async (req, res) => {
  const until = new Date(Date.now() + 24 * 60 * 60_000);
  await SoftwareUpdatePreferences.findOneAndUpdate({}, { $set: { remindUntil: until } }, { upsert: true, new: true });
  await audit(req, { action: 'software_update.reminded_later', entity: 'SoftwareUpdatePreferences', details: { until } });
  res.json({ data: { remindUntil: until } });
});

router.post('/settings/software-updates/schedule', ...ADMIN, async (req, res) => {
  const body = parse(z.object({ at: z.string().datetime({ offset: true }) }).strict(), req.body);
  const at = new Date(body.at);
  if (at.getTime() < Date.now() + 60_000 || at.getTime() > Date.now() + 90 * 24 * 60 * 60_000) throw badRequest('Choose a scheduled time between one minute and 90 days from now.');
  const prefs = await preferences();
  if (!windowsUpdaterReady()) throw unprocessable('Install the Windows updater by rerunning the Administrator installer before scheduling updates.', 'UPDATER_NOT_INSTALLED');
  const release = await checkForUpdate(prefs.channel as UpdateChannel);
  if (!release) throw conflict(`There is no newer ${prefs.channel} update to schedule.`, 'NO_UPDATE_AVAILABLE');
  await SoftwareUpdatePreferences.findOneAndUpdate({}, { $set: { scheduledAt: at, remindUntil: null } }, { upsert: true, new: true });
  await enqueue('softwareUpdate.scheduled', { tag: release.tag, releaseVersion: release.version }, {
    runAt: at, dedupeKey: `software-update:${req.tenant!._id}:${release.tag}:${at.toISOString()}`,
  });
  await audit(req, { action: 'software_update.scheduled', entity: 'SoftwareUpdate', details: { version: release.version, tag: release.tag, at } });
  res.json({ data: await updateStatus() });
});

router.delete('/settings/software-updates/schedule', ...ADMIN, async (req, res) => {
  await SoftwareUpdatePreferences.findOneAndUpdate({}, { $unset: { scheduledAt: 1 } });
  await audit(req, { action: 'software_update.schedule_cancelled', entity: 'SoftwareUpdatePreferences' });
  res.json({ data: await updateStatus() });
});

router.post('/settings/software-updates/start', ...ADMIN, async (req, res) => {
  const body = parse(z.object({ confirmed: z.literal(true), version: z.string().max(40).optional(), commit: z.string().regex(/^[a-f0-9]{40}$/i).optional() }).strict(), req.body);
  const prefs = await preferences();
  let release;
  try { release = await checkForUpdate(prefs.channel as UpdateChannel); }
  catch (err: any) { throw new AppError(502, 'UPDATE_CHECK_FAILED', `Could not verify the current Afey POS commit: ${String(err?.message ?? err).slice(0, 240)}`); }
  if (!release || (body.version && release.version !== body.version) || (body.commit && release.commit.toLowerCase() !== body.commit.toLowerCase())) throw conflict('That update is no longer the latest available commit. Check for updates again.', 'UPDATE_RELEASE_CHANGED');
  const safety = await canSafelyStart();
  if (!safety.safe) throw conflict(`Afey POS will wait until all tills are idle before updating (${safety.openShifts} open shift${safety.openShifts === 1 ? '' : 's'}, ${safety.activeSales} sale request${safety.activeSales === 1 ? '' : 's'} in progress). Close tills after serving customers, then try again or schedule the update.`, 'CHECKOUT_ACTIVE', safety);
  try {
    const run = await initiateUpdate(release, { id: req.auth!.userId, name: req.auth!.name });
    await audit(req, { action: 'software_update.started', entity: 'SoftwareUpdateRun', entityId: run.runId, details: { version: run.newVersion, tag: run.tag, commit: run.commit, channel: run.channel } });
    res.status(202).json({ data: publicRun(run) });
  } catch (err: any) {
    if (err instanceof AppError) throw err;
    throw unprocessable(String(err?.message ?? 'Could not start the Windows update helper.'), 'UPDATE_START_FAILED');
  }
});

router.get('/settings/software-updates/preferences', VIEW, async (_req, res) => {
  const p = await preferences();
  res.json({ data: { channel: p.channel, automatic: p.automatic, maintenanceStart: p.maintenanceStart, scheduledAt: p.scheduledAt ?? null, remindUntil: p.remindUntil ?? null } });
});

export const softwareUpdatesRoutes = router;
