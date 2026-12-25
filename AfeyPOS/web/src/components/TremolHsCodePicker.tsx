import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { Button, ErrorBox, Field, Select } from './ui';

export interface TremolHsCodeChoice {
  number: number;
  code: string;
  name: string;
  exempt: boolean;
  unit: string;
  vatRate: number;
}

interface HsCatalog {
  available: boolean;
  configId: string | null;
  configName: string;
  cuSerial: string;
  noHsCode: { code: ''; name: string; vatRate: number; exempt: false; available: boolean };
  vatRates: Record<'A' | 'B' | 'C' | 'D' | 'E', number> | null;
  codes: TremolHsCodeChoice[];
}

const NO_HS_CODE = '__g03_no_hs_code__';

/** Dropdown populated from the selected shop's live, read-only G03 HS table. */
export function TremolHsCodePicker({ value, onChange, label = 'G03 HS code' }: {
  value?: string;
  onChange: (choice: TremolHsCodeChoice | null) => void;
  label?: string;
}) {
  const catalog = useQuery({
    queryKey: ['tims-g03-hs-codes'],
    queryFn: () => api<{ data: HsCatalog }>('/tims/hs-codes').then((r) => r.data),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const codes = catalog.data?.codes ?? [];
  const found = value ? codes.find((item) => item.code === value) : undefined;
  const noHsLabel = catalog.data?.available
    ? catalog.data.noHsCode.available
      ? `NO HS CODE · CU blank row ${catalog.data.noHsCode.vatRate}% ${catalog.data.noHsCode.exempt ? 'exempt' : 'taxable'}`
      : 'NO HS CODE · no blank row programmed on CU'
    : 'NO HS CODE';
  const options = [
    ...(catalog.data?.available ? [{ value: NO_HS_CODE, label: noHsLabel }] : []),
    ...(value && !found ? [{ value, label: `${value} · ${catalog.data?.available ? 'stored code not found on this G03' : 'stored code; no G03 connected'}` }] : []),
    ...codes.map((item) => ({
      value: item.code,
      label: `${item.code} · ${item.vatRate}% ${item.exempt ? 'exempt' : 'taxable'}${item.name ? ` · ${item.name}` : ''}`,
    })),
  ];
  const selectValue = value === undefined ? '' : value || NO_HS_CODE;

  return <div>
    <Field label={label} hint="Optional during import. For fiscal signing, the product's VAT rate and tax treatment must match its G03 HS row. Without a code, the CU must have a blank-code row matching the product's rate and treatment.">
      <div className="flex flex-wrap gap-2">
        <Select className="min-w-64 flex-1" value={selectValue} disabled={catalog.isFetching || catalog.data?.available === false} onChange={(event) => {
          if (event.target.value === NO_HS_CODE) { onChange(null); return; }
          onChange(codes.find((item) => item.code === event.target.value) ?? null);
        }} placeholder={catalog.isFetching ? 'Loading G03 HS codes…' : catalog.data?.available ? 'Choose an HS code' : 'No enabled G03 configured'} options={options} />
        <Button size="sm" variant="secondary" loading={catalog.isFetching} disabled={catalog.isFetching} onClick={() => { void catalog.refetch(); }}>
          {catalog.data?.available ? 'Refresh G03 list' : 'Load G03 list'}
        </Button>
      </div>
    </Field>
    {catalog.data?.available && <p className="mt-1 text-xs text-ink-500">{codes.length} codes read from {catalog.data.configName}{catalog.data.cuSerial ? ` · CU ${catalog.data.cuSerial}` : ''}. VAT A: {catalog.data.vatRates?.A}%, B: {catalog.data.vatRates?.B}%.</p>}
    {catalog.data?.available === false && <p className="mt-1 text-xs text-ink-500">Set up an enabled Tremol G03 in TIMS settings, then refresh to load its actual HS codes. HS details can be saved later.</p>}
    {catalog.isError && <ErrorBox error={catalog.error} />}
  </div>;
}
