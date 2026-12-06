import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { Field, Input } from './ui';

interface KRAItemClass {
  code: string;
  name: string;
  level?: number;
  taxTyCd?: string;
  source?: string;
}

interface KRAItemClassList {
  classes: KRAItemClass[];
  updatedAt?: string;
}

/** Choose a KRA class or enter a numeric simulator/reference code. */
export function EtimsItemClassPicker({ value, onChange }: { value: string; onChange: (code: string) => void }) {
  const { can } = useAuth();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState('');
  const classes = useQuery({
    queryKey: ['etims-item-classes'],
    queryFn: () => api<{ data: KRAItemClassList }>('/etims/item-classes').then((r) => r.data),
    enabled: open || Boolean(value),
  });
  const options = classes.data?.classes ?? [];
  const known = options.find((item) => item.code === value);
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    return options.filter((item) => !q || item.code.includes(q) || item.name.toLowerCase().includes(q));
  }, [options, query]);

  async function refresh() {
    setRefreshing(true);
    setRefreshError('');
    try {
      const result = await api<{ data: KRAItemClassList & { warnings?: string[] } }>('/etims/item-classes/refresh', { method: 'POST', body: {} });
      await classes.refetch();
      if (result.data.warnings?.length) setRefreshError(result.data.warnings.join('; '));
    } catch (err: any) {
      setRefreshError(String(err?.message ?? err));
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <Field label="Item classification" hint="Choose a synced KRA code for live VSCU. Simulator/reference codes may use up to 32 digits; live KRA VSCU requires an active 10-digit code.">
      <div className="space-y-2">
        <div className="flex gap-2">
          <Input inputMode="numeric" maxLength={32} value={value} placeholder="Search or enter a code" onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, 32))} />
          <button type="button" onClick={() => setOpen((current) => !current)}
            className="shrink-0 rounded-md border border-ink-200 px-3 text-sm font-semibold text-ink-700 hover:bg-ink-50 dark:border-ink-700 dark:text-ink-200 dark:hover:bg-ink-800">
            {open ? 'Close' : 'Choose'}
          </button>
        </div>
        {known && !open && <div className="text-xs text-emerald-600">{known.name} · {known.code}</div>}
        {value && !open && value.length !== 10 && <div className="text-xs text-amber-700">Saved for simulator/reference use. Live KRA VSCU needs an active 10-digit code.</div>}
        {value && !known && value.length === 10 && !open && <div className="text-xs text-amber-700">This code is not in the cached active KRA list. Confirm it before registering this product.</div>}
        {open && (
          <div className="rounded-lg border border-ink-100 bg-white p-2 dark:border-ink-800 dark:bg-ink-900">
            <div className="flex gap-2">
              <Input autoFocus value={query} placeholder="Search KRA code or description" onChange={(e) => setQuery(e.target.value)} />
              {can('integrations.manage') && <button type="button" onClick={refresh} disabled={refreshing}
                className="shrink-0 rounded-md border border-ink-200 px-3 text-xs font-semibold text-ink-700 disabled:opacity-50 dark:border-ink-700 dark:text-ink-200">
                {refreshing ? 'Syncing…' : 'Sync from KRA'}
              </button>}
            </div>
            {refreshError && <div className="mt-2 text-xs text-amber-700">{refreshError}</div>}
            {classes.isLoading && <div className="px-2 py-3 text-sm text-ink-500">Loading cached KRA codes…</div>}
            {!classes.isLoading && matches.length === 0 && <div className="px-2 py-3 text-sm text-ink-500">No cached code matches. A manager can sync the initialized eTIMS device, or enter a code confirmed with KRA.</div>}
            <div className="mt-2 max-h-64 overflow-y-auto">
              {matches.map((item) => (
                <button key={item.code} type="button" onClick={() => { onChange(item.code); setOpen(false); setQuery(''); }}
                  className={`flex w-full items-start justify-between gap-3 rounded-md px-2 py-1.5 text-left text-sm hover:bg-brand-50 dark:hover:bg-ink-800 ${value === item.code ? 'bg-brand-50 dark:bg-ink-800' : ''}`}>
                  <span className="text-ink-700 dark:text-ink-200">{item.name}</span>
                  <span className="shrink-0 font-mono text-xs text-ink-400">{item.code}</span>
                </button>
              ))}
            </div>
            {classes.data?.updatedAt && <div className="mt-2 text-right text-[11px] text-ink-400">Last synced {new Date(classes.data.updatedAt).toLocaleString()}</div>}
          </div>
        )}
      </div>
    </Field>
  );
}
