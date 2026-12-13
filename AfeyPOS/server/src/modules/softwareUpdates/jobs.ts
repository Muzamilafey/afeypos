import { Tenant } from '../../models/index.js';
import { audit } from '../../lib/audit.js';
import { runInTenant } from '../../lib/context.js';
import { enqueue, registerJob } from '../../jobs/queue.js';
import { canSafelyStart, cachedUpdate, checkForUpdate, initiateUpdate, preferences, updateStatus, type UpdateChannel } from './service.js';

const localHourMinute = (at: Date, timezone: string) => new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
const localDay = (at: Date, timezone: string) => new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
const UPDATE_CHECK_TIMEZONE = 'Africa/Nairobi';

/** Queue one GitHub update check per day at 09:00 East Africa Time, independent of page visits. */
export async function enqueueDailyUpdateChecks(now = new Date()) {
  if (!localHourMinute(now, UPDATE_CHECK_TIMEZONE).startsWith('09:')) return;
  const day = localDay(now, UPDATE_CHECK_TIMEZONE);
  for (const tenant of await Tenant.find({ status: 'active' }, { _id: 1 }).lean()) {
    await runInTenant(tenant._id, async () => {
      const pref = await preferences();
      const lastDay = pref.lastCheckedAt ? localDay(new Date(pref.lastCheckedAt), UPDATE_CHECK_TIMEZONE) : null;
      if (lastDay === day) return;
      await enqueue('softwareUpdate.dailyCheck', {}, {
        dedupeKey: `software-daily-check:${tenant._id}:${day}`,
        maxAttempts: 1,
      });
    });
  }
}

export async function runDailyUpdateCheck() {
  const channel = (await preferences()).channel as UpdateChannel;
  try {
    const release = await checkForUpdate(channel);
    await audit(null, { action: 'software_update.checked', entity: 'SoftwareUpdate', details: { channel, available: Boolean(release), version: release?.version ?? null, commit: release?.commit ?? null, source: 'daily', timezone: UPDATE_CHECK_TIMEZONE } });
  } catch (err: any) {
    await audit(null, { action: 'software_update.check_failed', entity: 'SoftwareUpdate', details: { channel, source: 'daily', timezone: UPDATE_CHECK_TIMEZONE, reason: String(err?.message ?? 'GitHub unavailable').slice(0, 200) } });
    throw err;
  }
}

/** Called by the existing durable queue at the administrator-selected local maintenance time. */
export async function enqueueAutomaticUpdateChecks(now = new Date()) {
  for (const tenant of await Tenant.find({ status: 'active' }, { _id: 1, settings: 1 }).lean()) {
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || tenant.settings?.timezone || 'Africa/Nairobi';
    const local = localHourMinute(now, timezone);
    await runInTenant(tenant._id, async () => {
      const pref = await preferences();
      if (pref.automatic && local === (pref.maintenanceStart ?? '03:00')) {
        const day = localDay(now, timezone);
        await enqueue('softwareUpdate.automatic', {}, { dedupeKey: `software-auto:${tenant._id}:${day}` });
      }
    });
  }
}

export async function runAutomaticUpdate(tenantId?: unknown) {
  const pref = await preferences();
  if (!pref.automatic) return;
  const channel = pref.channel as UpdateChannel;
  const release = await cachedUpdate(channel);
  if (!release) return;
  if (!(await updateStatus()).updateAvailable) return;
  const safety = await canSafelyStart();
  if (!safety.safe) {
    const next = new Date(Date.now() + 30 * 60_000);
    await enqueue('softwareUpdate.automatic', {}, { runAt: next, dedupeKey: `software-auto-retry:${String(tenantId)}:${Math.floor(next.getTime() / 60_000)}` });
    await audit(null, { action: 'software_update.postponed', entity: 'SoftwareUpdate', details: { version: release.version, reason: 'open tills or active sale requests', openShifts: safety.openShifts, activeSales: safety.activeSales } });
    return;
  }
  await initiateUpdate(release, { name: 'Automatic update' }, true);
}

export async function runScheduledUpdate(payload: { tag?: string; releaseVersion?: string }, jobTenantId: unknown) {
  const pref = await preferences();
  if (!pref.scheduledAt || new Date(pref.scheduledAt).getTime() > Date.now()) return;
  const release = await cachedUpdate(pref.channel as UpdateChannel);
  if (!release || payload.tag && release.tag !== payload.tag || payload.releaseVersion && release.version !== payload.releaseVersion) {
    const prefsModel = await import('../../models/index.js').then(({ SoftwareUpdatePreferences }) => SoftwareUpdatePreferences.findOne({}));
    if (prefsModel) { prefsModel.scheduledAt = null; await prefsModel.save(); }
    await audit(null, { action: 'software_update.schedule_failed', entity: 'SoftwareUpdate', details: { reason: 'the scheduled release is no longer available' } });
    return;
  }
  const safety = await canSafelyStart();
  if (!safety.safe) {
    const next = new Date(Date.now() + 30 * 60_000);
    const prefsModel = await import('../../models/index.js').then(({ SoftwareUpdatePreferences }) => SoftwareUpdatePreferences.findOne({}));
    if (prefsModel) { prefsModel.scheduledAt = next; await prefsModel.save(); }
    await enqueue('softwareUpdate.scheduled', { tag: release.tag, releaseVersion: release.version }, {
      runAt: next, dedupeKey: `software-scheduled:${String(jobTenantId)}:${Math.floor(next.getTime() / 60_000)}`,
    });
    await audit(null, { action: 'software_update.postponed', entity: 'SoftwareUpdate', details: { version: release.version, retryAt: next, reason: 'a checkout shift is still open' } });
    return;
  }
  await initiateUpdate(release, { name: 'Scheduled update' }, true);
}

registerJob('softwareUpdate.automatic', async (_payload, job) => runAutomaticUpdate(job.tenantId));
registerJob('softwareUpdate.scheduled', async (payload, job) => runScheduledUpdate(payload as { tag?: string; releaseVersion?: string }, job.tenantId));
registerJob('softwareUpdate.dailyCheck', async () => runDailyUpdateCheck());
