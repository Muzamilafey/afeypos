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
  digitaxEnabled?: boolean;
}

const DIGITAX_COMMON_CLASSES = [
  { code: '99000000', name: 'VAT Act' },
  { code: '99010000', name: 'Goods' },
  { code: '99011000', name: 'Exempt Goods (Paragraph 1–99)' },
  { code: '99020000', name: 'Services' },
  { code: '99022000', name: 'Zero-Rated Service' },
  { code: '99030000', name: 'Goods or Service' },
  { code: '50000000', name: 'Food, Beverage and Tobacco Products' },
  { code: '53100000', name: 'Clothing' },
  { code: '14000000', name: 'Paper Materials and Products' },
  { code: '42120000', name: 'Veterinary Equipment and Supplies' },
  { code: '81160000', name: 'Information Technology Service Delivery' },
  { code: '78000000', name: 'Transportation, Storage and Mail Services' },
  { code: '95000000', name: 'Land, Buildings and Structures' },
  { code: '85000000', name: 'Healthcare Services' },
  { code: '86000000', name: 'Education and Training Services' },
  { code: '99021002', name: 'Insurance and Reinsurance Services' },
  { code: '15000000', name: 'Fuels, Additives and Lubricants' },
];

/** Choose a KRA class and enter the separate DigiTax UNSPSC-based class. */
export function EtimsItemClassPicker({ value, onChange, digitaxValue, onDigitaxChange }: { value: string; onChange: (code: string) => void; digitaxValue?: string; onDigitaxChange?: (code: string) => void }) {
  const { can } = useAuth();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [digitaxOpen, setDigitaxOpen] = useState(false);
  const [digitaxQuery, setDigitaxQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState('');
  const classes = useQuery({
    queryKey: ['etims-item-classes'],
    queryFn: () => api<{ data: KRAItemClassList }>('/etims/item-classes').then((r) => r.data),
  });
  const options = classes.data?.classes ?? [];
  const known = options.find((item) => item.code === value);
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    return options.filter((item) => !q || item.code.includes(q) || item.name.toLowerCase().includes(q));
  }, [options, query]);
  const digitaxKnown = DIGITAX_COMMON_CLASSES.find((item) => item.code === digitaxValue);
  const digitaxMatches = useMemo(() => {
    const q = digitaxQuery.trim().toLowerCase();
    return DIGITAX_COMMON_CLASSES.filter((item) => !q || item.code.includes(q) || item.name.toLowerCase().includes(q));
  }, [digitaxQuery]);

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
    <div className="space-y-3">
      <Field label="KRA item class (OSCU/VSCU)" hint="Use an active 10-digit KRA code for direct OSCU/VSCU registration. Optional for DigiTax-only setups.">
        <div className="space-y-2">
        <div className="flex gap-2">
          <Input inputMode="numeric" maxLength={32} value={value} placeholder="Enter a KRA code" onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, 32))} />
          <button type="button" onClick={() => setOpen((current) => !current)}
            className="shrink-0 rounded-md border border-ink-200 px-3 text-sm font-semibold text-ink-700 hover:bg-ink-50 dark:border-ink-700 dark:text-ink-200 dark:hover:bg-ink-800">
            {open ? 'Close' : 'Choose'}
          </button>
        </div>
        {known && !open && <div className="text-xs text-emerald-600">Selected: {known.name} · {known.code}</div>}
        {value && !open && value.length !== 10 && <div className="text-xs text-amber-700">Saved for simulator/reference use. Live KRA VSCU needs an active 10-digit code.</div>}
        {value && !known && value.length === 10 && !open && <div className="text-xs text-amber-700">This code is not in the cached active KRA list. Confirm it before registering this product.</div>}
        {open && (
          <div className="rounded-lg border border-ink-100 bg-white p-2 dark:border-ink-800 dark:bg-ink-900">
            <div className="flex gap-2">
              <Input autoFocus value={query} placeholder="Search by KRA name or code" onChange={(e) => setQuery(e.target.value)} />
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
      {classes.data?.digitaxEnabled && !classes.isFetching && onDigitaxChange && <>
      <Field label="DigiTax item class" hint="Search the common classes by name or code, or enter another 8-digit code from DigiTax's classification table.">
        <div className="space-y-2">
          <div className="flex gap-2">
            <Input inputMode="numeric" maxLength={8} value={digitaxValue ?? ''} placeholder="Enter an 8-digit code" onChange={(e) => onDigitaxChange(e.target.value.replace(/\D/g, '').slice(0, 8))} />
            <button type="button" onClick={() => setDigitaxOpen((current) => !current)}
              className="shrink-0 rounded-md border border-ink-200 px-3 text-sm font-semibold text-ink-700 hover:bg-ink-50 dark:border-ink-700 dark:text-ink-200 dark:hover:bg-ink-800">
              {digitaxOpen ? 'Close' : 'Choose'}
            </button>
          </div>
          {digitaxKnown && !digitaxOpen && <div className="text-xs text-emerald-600">Selected: {digitaxKnown.name} · {digitaxKnown.code}</div>}
          {digitaxValue && !digitaxKnown && !digitaxOpen && <div className="text-xs text-ink-500">Using custom DigiTax class code {digitaxValue}</div>}
          {digitaxOpen && <div className="rounded-lg border border-ink-100 bg-white p-2 dark:border-ink-800 dark:bg-ink-900">
            <Input autoFocus value={digitaxQuery} placeholder="Search by DigiTax class name or code" onChange={(e) => setDigitaxQuery(e.target.value)} />
            {digitaxMatches.length === 0 && <div className="px-2 py-3 text-sm text-ink-500">No common classes match. Enter the verified 8-digit code above.</div>}
            <div className="mt-2 max-h-64 overflow-y-auto">
              {digitaxMatches.map((item) => (
                <button key={item.code} type="button" onClick={() => { onDigitaxChange(item.code); setDigitaxOpen(false); setDigitaxQuery(''); }}
                  className={`flex w-full items-start justify-between gap-3 rounded-md px-2 py-1.5 text-left text-sm hover:bg-brand-50 dark:hover:bg-ink-800 ${digitaxValue === item.code ? 'bg-brand-50 dark:bg-ink-800' : ''}`}>
                  <span className="text-ink-700 dark:text-ink-200">{item.name}</span>
                  <span className="shrink-0 font-mono text-xs text-ink-400">{item.code}</span>
                </button>
              ))}
            </div>
          </div>}
        </div>
      </Field>
      <details className="rounded-md border border-ink-100 px-3 py-2 text-xs text-ink-600 dark:border-ink-800 dark:text-ink-300">
        <summary className="cursor-pointer font-semibold text-ink-700 dark:text-ink-200">Which DigiTax item class code should I use?</summary>
        <div className="mt-2 space-y-2">
          <p>DigiTax requires a class code for raw materials, finished products, and services. Use an 8-digit code from its item classification table; the broad values below are for testing or convenience.</p>
          <ol className="list-decimal space-y-1 pl-5">
            <li>Search the item in the <a className="underline" href="https://www.ungm.org/public/unspsc" target="_blank" rel="noreferrer">UNGM UNSPSC list</a> or <a className="underline" href="https://usa.databasesets.com/unspsc" target="_blank" rel="noreferrer">USA UNSPSC list</a>. Try a shorter name or synonym if needed.</li>
            <li>Take the first four digits of the closest UNSPSC result, then find matching entries in DigiTax's <a className="underline" href="https://ke.docs.digitax.tech/docs/items-item-classification-table" target="_blank" rel="noreferrer">Item Classification Table</a>.</li>
            <li>Choose the closest available description. For example, UNSPSC 42142903 can map to the broader DigiTax class 42140000 when no closer class is listed.</li>
          </ol>
          <p>For production, select the closest specific class; use broad defaults only when appropriate for testing.</p>
          <div className="overflow-x-auto">
            <table className="min-w-full text-left">
              <thead><tr><th className="pr-3">Code</th><th>Common class</th></tr></thead>
              <tbody>
                {DIGITAX_COMMON_CLASSES.map(({ code, name }) => <tr key={code}><td className="pr-3 font-mono">{code}</td><td>{name}</td></tr>)}
              </tbody>
            </table>
          </div>
        </div>
      </details>
      </>}
    </div>
  );
}
