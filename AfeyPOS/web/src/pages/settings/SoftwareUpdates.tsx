import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { dateTime } from '../../lib/format';
import { Badge, Button, Card, Checkbox, ErrorBox, Field, Input, Loading, Modal, PageHeader, Select, StatusBadge, useToast } from '../../components/ui';
import { DataTable } from '../../components/DataTable';
import { Icon } from '../../components/icons';

type UpdateRun = {
  id: string; previousVersion: string; newVersion: string; tag: string; commit: string; channel: 'commit' | 'stable' | 'beta';
  initiatorName?: string | null;
  status: string; stage: string; percent: number | null; downloadedBytes: number | null; totalBytes: number | null;
  message: string; startedAt?: string | null; completedAt?: string | null; backupLocation?: string | null;
  migrationStatus: string; rollbackStatus: string; error?: string | null; logTail?: string[];
};
type Release = {
  version: string; tag: string; commit: string; channel: 'commit' | 'stable' | 'beta'; publishedAt: string; notes: string; sizeBytes: number;
  manifest: { components: string[]; dependencyChanges: string[]; migrations: string[] };
};
type Status = {
  installed: { version: string; commit: string | null; tag: string | null; installedAt: string | null };
  latest: Release | null; updateAvailable: boolean; channel: 'commit' | 'stable' | 'beta'; automatic: boolean; maintenanceStart: string;
  scheduledAt: string | null; remindUntil: string | null; lastCheckedAt: string | null; lastSuccessfulAt: string | null;
  serverTimeZone: string;
  updaterInstalled: boolean; installationMode: string; activeRun: UpdateRun | null;
};

const stages: Record<string, string> = {
  preparing: 'Preparing update', compatibility: 'Checking compatibility', backup: 'Creating backup', download: 'Downloading update',
  verify: 'Verifying package', dependencies: 'Installing dependencies', migrations: 'Applying database changes',
  activate: 'Activating version', restart: 'Restarting Afey POS', health: 'Running health checks', completed: 'Update completed', rollback: 'Restoring previous version',
};
const bytes = (n?: number | null) => {
  if (!Number.isFinite(n) || !n) return '0 B';
  const unit = n >= 1024 ** 3 ? 'GB' : n >= 1024 ** 2 ? 'MB' : n >= 1024 ? 'KB' : 'B';
  const div = unit === 'GB' ? 1024 ** 3 : unit === 'MB' ? 1024 ** 2 : unit === 'KB' ? 1024 : 1;
  return `${(n / div).toFixed(unit === 'B' ? 0 : 1)} ${unit}`;
};
const elapsed = (at?: string | null) => at ? `${Math.max(0, Math.floor((Date.now() - new Date(at).getTime()) / 1000))} sec` : '—';

export function SoftwareUpdatesPage() {
  const { me } = useAuth();
  const toast = useToast();
  const [error, setError] = useState<unknown>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [scheduleValue, setScheduleValue] = useState('');
  const [clock, setClock] = useState(Date.now());
  const checkedOnOpen = useRef(false);
  const isAdmin = Boolean(me?.user.roles.some((r) => r === 'tenant_owner' || r === 'business_admin'));
  const q = useQuery({
    queryKey: ['software-updates'],
    queryFn: () => api<{ data: Status; history: UpdateRun[] }>('/settings/software-updates'),
    refetchInterval: (query) => query.state.data?.data.activeRun ? 2000 : 30_000,
    refetchOnWindowFocus: true,
  });
  const data = q.data?.data;
  const run = data?.activeRun;
  const history = q.data?.history ?? [];
  const queryRef = useRef(q);
  queryRef.current = q;
  const refresh = useCallback(() => queryRef.current.refetch(), []);

  const check = useCallback(async (channel?: 'commit' | 'stable' | 'beta') => {
    setError(null);
    try {
      await api('/settings/software-updates/check', { body: channel ? { channel } : {} });
      await refresh();
    } catch (e) { setError(e); }
  }, [refresh]);

  useEffect(() => {
    if (!data || checkedOnOpen.current) return;
    checkedOnOpen.current = true;
    const last = data.lastCheckedAt ? new Date(data.lastCheckedAt).getTime() : 0;
    if (Date.now() - last > 60 * 60_000) void check(data.channel);
  }, [data, check]);

  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 1000);
    const periodic = setInterval(() => {
      if (document.visibilityState === 'visible' && !data?.activeRun && (!data?.lastCheckedAt || Date.now() - new Date(data.lastCheckedAt).getTime() > 6 * 60 * 60_000)) void check(data?.channel);
    }, 60_000);
    return () => { clearInterval(timer); clearInterval(periodic); };
  }, [data?.activeRun, data?.channel, data?.lastCheckedAt, check]);

  const savePreferences = async (patch: Record<string, unknown>) => {
    setError(null);
    try {
      await api('/settings/software-updates/preferences', { method: 'PATCH', body: patch });
      if (patch.channel) await api('/settings/software-updates/check', { body: { channel: patch.channel } });
      await refresh(); toast.success('Update settings saved');
    }
    catch (e) { setError(e); }
  };
  const start = async () => {
    if (!data?.latest) return;
    setError(null);
    try {
      await api('/settings/software-updates/start', { body: { confirmed: true, version: data.latest.version, commit: data.latest.commit } });
      setConfirmOpen(false);
      await refresh();
      toast.success('Afey POS update queued');
    } catch (e) { setError(e); }
  };
  const remind = async () => {
    setError(null);
    try { await api('/settings/software-updates/remind', { body: {} }); await refresh(); setConfirmOpen(false); toast.success('We’ll remind you tomorrow'); }
    catch (e) { setError(e); }
  };
  const schedule = async () => {
    if (!scheduleValue || Number.isNaN(new Date(scheduleValue).getTime())) { setError('Choose a date and time for the update.'); return; }
    setError(null);
    try {
      await api('/settings/software-updates/schedule', { body: { at: new Date(scheduleValue).toISOString() } });
      await refresh(); setScheduleOpen(false); setConfirmOpen(false); toast.success('Update scheduled');
    } catch (e) { setError(e); }
  };
  const cancelSchedule = async () => {
    try { await api('/settings/software-updates/schedule', { method: 'DELETE' }); await refresh(); toast.success('Scheduled update cancelled'); }
    catch (e) { setError(e); }
  };

  const activeAge = useMemo(() => { void clock; return elapsed(run?.startedAt); }, [run?.startedAt, clock]);
  if (!data) return <Loading />;

  return (
    <div className="max-w-5xl">
      <PageHeader title="Software updates" subtitle="Check and install Afey POS commits or published releases on this computer" actions={<Button variant="secondary" loading={q.isFetching} onClick={() => void check(data.channel)}><Icon name="refresh" className="h-4 w-4" />Check for updates</Button>} />
      <ErrorBox error={error} />

      {!data.updaterInstalled && <div role="status" className="mb-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-100">
        Update checking works here, but staged installation is not enabled on this installation. Run the Afey POS Windows installer as Administrator to install the independent updater task.
      </div>}

      {data.latest && data.updateAvailable && !run && (!data.remindUntil || new Date(data.remindUntil).getTime() <= Date.now()) && (
        <Card className="mb-3 border-brand-300 dark:border-brand-800">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 gap-3"><span className="rounded-full bg-brand-50 p-2 text-brand-700 dark:bg-brand-950/50 dark:text-brand-200"><Icon name="download" className="h-5 w-5" /></span><div>
              <h2 className="font-bold">New Afey POS update available</h2>
              <p className="mt-1 text-sm text-ink-600 dark:text-ink-300">{data.installed.version} → {data.latest.version} · {data.latest.channel === 'commit' ? 'commit dated' : 'released'} {dateTime(data.latest.publishedAt)}{data.latest.sizeBytes ? ` · ${bytes(data.latest.sizeBytes)}` : ' · built from source on this computer'}</p>
              <p className="mt-1 text-xs text-ink-500">{data.latest.channel === 'commit' ? 'Latest commit on the repository default branch' : data.latest.channel === 'stable' ? 'Stable release' : 'Beta release'} · commit {data.latest.commit.slice(0, 12)}</p>
            </div></div>
            <div className="flex flex-wrap gap-2"><Button disabled={!isAdmin || !data.updaterInstalled} onClick={() => setConfirmOpen(true)}>Update now</Button><Button variant="secondary" disabled={!isAdmin || !data.updaterInstalled} onClick={() => setConfirmOpen(true)}>Schedule</Button><Button variant="ghost" disabled={!isAdmin} onClick={() => void remind()}>Remind me later</Button></div>
          </div>
          {data.latest.notes && <details className="mt-3 border-t border-ink-100 pt-2 text-sm dark:border-ink-800"><summary className="cursor-pointer font-semibold">Release notes</summary><pre className="mt-2 whitespace-pre-wrap font-sans text-xs text-ink-600 dark:text-ink-300">{data.latest.notes}</pre></details>}
          <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-xs text-ink-500"><span>Changes: {data.latest.manifest.components.join(', ') || 'Application'}</span><span>Dependencies: {data.latest.manifest.dependencyChanges.join(', ') || 'No dependency changes'}</span><span>Database migrations: {data.latest.manifest.migrations.length ? data.latest.manifest.migrations.join(', ') : 'None'}</span></div>
        </Card>
      )}

      <div className="mb-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Card><p className="text-xs uppercase tracking-wide text-ink-500">Installed version</p><p className="mt-1 text-xl font-bold">{data.installed.version}</p><p className="mt-1 break-all text-xs text-ink-500">Commit {data.installed.commit ?? 'Unknown (older installation)'}</p></Card>
        <Card><p className="text-xs uppercase tracking-wide text-ink-500">Latest available</p><p className="mt-1 text-xl font-bold">{data.latest?.version ?? (data.channel === 'commit' ? 'No newer commit' : 'No newer release')}</p><p className="mt-1 break-all text-xs text-ink-500">Commit {data.latest?.commit ?? '—'}</p></Card>
        <Card><p className="text-xs uppercase tracking-wide text-ink-500">Update status</p><div className="mt-2">{run ? <StatusBadge status={run.status} /> : <Badge tone={data.updateAvailable ? 'blue' : 'green'}>{data.updateAvailable ? 'Update available' : 'Up to date'}</Badge>}</div><p className="mt-2 text-xs text-ink-500">Source: {data.channel === 'commit' ? 'Latest commit' : `${data.channel} release`}</p></Card>
        <Card><p className="text-xs uppercase tracking-wide text-ink-500">Installation</p><p className="mt-1 text-sm font-semibold">{data.installationMode}</p><p className="mt-1 text-xs text-ink-500">Installed {data.installed.installedAt ? dateTime(data.installed.installedAt) : 'date unavailable'}</p></Card>
      </div>

      <Card title="Update controls" className="mb-3">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Update source" hint="Latest commit tracks the repository default branch; each pushed commit can be installed without a release workflow."><Select value={data.channel} disabled={!isAdmin} onChange={(e) => void savePreferences({ channel: e.target.value })} options={[{ value: 'commit', label: 'Latest commit' }, { value: 'stable', label: 'Stable release' }, { value: 'beta', label: 'Beta release' }]} /></Field>
          <div className="rounded-md bg-ink-50 p-3 text-sm dark:bg-ink-950/40"><div className="font-semibold">Last checked</div><div className="mt-1">{data.lastCheckedAt ? dateTime(data.lastCheckedAt) : 'Not checked yet'}</div><div className="mt-2 text-xs text-ink-500">This page checks on opening and periodically while visible.</div></div>
          <div className="sm:col-span-2 flex flex-wrap items-center justify-between gap-3 border-t border-ink-100 pt-3 dark:border-ink-800">
              <div><Checkbox label={`Install ${data.channel} updates automatically during the maintenance window`} checked={data.automatic} disabled={!isAdmin || !data.updaterInstalled} onChange={(v) => void savePreferences({ automatic: v })} /><p className="mt-1 text-xs text-ink-500">Updates are postponed while any till shift or sale request is active.</p></div>
          <Field label={`Maintenance time (server local time${data.serverTimeZone ? ` · ${data.serverTimeZone}` : ''})`}><Input type="time" className="w-36" value={data.maintenanceStart} disabled={!isAdmin} onChange={(e) => void savePreferences({ maintenanceStart: e.target.value })} /></Field>
          </div>
        </div>
        {data.scheduledAt && <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900 dark:border-blue-900 dark:bg-blue-950/30 dark:text-blue-100"><span>Scheduled for {dateTime(data.scheduledAt)} (local computer time)</span>{isAdmin && <Button size="sm" variant="secondary" onClick={() => void cancelSchedule()}>Cancel schedule</Button>}</div>}
      </Card>

      {run && <Card title="Update progress" className="mb-3">
        <div className="flex flex-wrap items-center justify-between gap-2"><div><p className="font-semibold">{stages[run.stage] ?? run.stage}</p><p className="mt-0.5 text-sm text-ink-500">{run.message} · running {activeAge}</p></div><StatusBadge status={run.status} /></div>
        <div className="mt-3 h-2 overflow-hidden rounded-full bg-ink-100 dark:bg-ink-800" role="progressbar" aria-label="Update progress" aria-valuenow={run.percent ?? undefined} aria-valuemin={0} aria-valuemax={100}>
          {run.percent == null ? <div className="h-full w-1/3 animate-pulse rounded-full bg-brand-500" /> : <div className="h-full rounded-full bg-brand-500 transition-[width]" style={{ width: `${run.percent}%` }} />}
        </div>
        <div className="mt-1 flex justify-between text-xs text-ink-500"><span>{run.stage === 'download' && run.totalBytes ? `${bytes(run.downloadedBytes)} of ${bytes(run.totalBytes)}` : 'Progress is indeterminate for this step'}</span><span>{run.percent == null ? 'Working' : `${run.percent}%`}</span></div>
        {run.error && <p className="mt-3 rounded-md bg-red-50 p-2 text-sm text-red-800 dark:bg-red-950/40 dark:text-red-200">{run.error}</p>}
        {run.logTail?.length ? <details className="mt-3"><summary className="cursor-pointer text-xs font-semibold">Update log</summary><pre className="mt-2 max-h-48 overflow-auto rounded bg-ink-950 p-3 text-[11px] text-ink-100">{run.logTail.join('\n')}</pre></details> : null}
      </Card>}

      {history.length > 0 && <Card title="Update history">
        <DataTable rows={history} columns={[
          { key: 'time', header: 'Started', render: (r: UpdateRun) => <span>{r.startedAt ? dateTime(r.startedAt) : 'Scheduled'}<span className="block text-xs text-ink-500">{r.initiatorName ?? 'Administrator'}{r.startedAt && r.completedAt ? ` · ${Math.round((new Date(r.completedAt).getTime() - new Date(r.startedAt).getTime()) / 1000)} sec` : ''}</span></span> },
          { key: 'version', header: 'Version', render: (r: UpdateRun) => <span>{r.previousVersion} → {r.newVersion}<span className="block text-xs text-ink-500">{r.tag} · {r.commit.slice(0, 12)}</span></span> },
          { key: 'channel', header: 'Channel', render: (r: UpdateRun) => r.channel },
          { key: 'result', header: 'Result', render: (r: UpdateRun) => <div><StatusBadge status={r.status} />{r.logTail?.length ? <details className="mt-1"><summary className="cursor-pointer text-xs text-ink-500">Details and log</summary><pre className="mt-1 max-h-36 max-w-lg overflow-auto whitespace-pre-wrap rounded bg-ink-950 p-2 text-[10px] text-ink-100">{r.logTail.join('\n')}</pre></details> : null}</div> },
          { key: 'backup', header: 'Backup / migration', render: (r: UpdateRun) => <span className="text-xs">{r.backupLocation ? 'Backup verified' : '—'} · {r.migrationStatus}</span> },
        ]} />
      </Card>}

      {!isAdmin && <p className="mt-3 text-xs text-ink-500">Only a business owner or administrator can schedule, configure, or install updates.</p>}

      <Modal open={confirmOpen} onClose={() => setConfirmOpen(false)} title="Update Afey POS?" subtitle={data.latest ? `${data.installed.version} → ${data.latest.version} · ${data.latest.channel}` : ''} icon="download" variant="center" size="md">
        <p className="text-sm text-ink-600 dark:text-ink-300">A new version is available. Afey POS will safely download and install it. Your business data, sales, inventory, customers and settings will be preserved. The app may temporarily restart during installation.</p>
        <ErrorBox error={error} />
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={() => { setConfirmOpen(false); setScheduleOpen(true); }}>Schedule update</Button>
          <Button variant="secondary" onClick={() => void remind()}>Remind me later</Button>
          <Button variant="secondary" onClick={() => setConfirmOpen(false)}>Cancel</Button>
          <Button disabled={!isAdmin || !data.updaterInstalled || Boolean(run)} onClick={() => void start()}>Continue update</Button>
        </div>
      </Modal>

      <Modal open={scheduleOpen} onClose={() => setScheduleOpen(false)} title="Schedule update" subtitle="The computer's local time is used. The installer waits for tills to become idle." icon="calendar" variant="center" size="sm">
        <Field label="Date and time"><Input type="datetime-local" value={scheduleValue} onChange={(e) => setScheduleValue(e.target.value)} /></Field>
        <ErrorBox error={error} />
        <div className="mt-5 flex flex-wrap justify-end gap-2"><Button variant="secondary" onClick={() => setScheduleOpen(false)}>Cancel</Button><Button disabled={!data.latest || !isAdmin || !data.updaterInstalled} onClick={() => void schedule()}>Schedule</Button></div>
      </Modal>
    </div>
  );
}
