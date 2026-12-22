import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { api, newRequestId } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useList, useLocations } from '../../lib/hooks';
import { dateTime, money, qty } from '../../lib/format';
import { DataTable } from '../../components/DataTable';
import { ProductPicker } from '../../components/ProductPicker';
import { Badge, Button, Card, Checkbox, ErrorBox, Field, Input, Loading, Modal, MoneyInput, PageHeader, Select, Stat, StatusBadge, useConfirm, useToast } from '../../components/ui';
import { Icon } from '../../components/icons';
import { labelBarcodeSvg } from '@afeypos/shared';
import { PrintingVisual } from '../../components/PayVisuals';
import { bridge, bridgeConfigured } from '../../lib/bridge';
import { printHtmlString } from '../../lib/printing';

function useWarehouseSelect() {
  const locs = useLocations();
  const [wh, setWh] = useState('');
  const options = (locs.data?.warehouses ?? []).map((w) => ({ value: w._id, label: w.name }));
  const name = (id: string) => locs.data?.warehouses.find((w) => w._id === id)?.name ?? '—';
  return { wh, setWh, options, name, defaultId: locs.data?.warehouses.find((w) => w.isDefault)?._id ?? options[0]?.value };
}

export function StockLevelsPage() {
  const [params] = useSearchParams();
  const w = useWarehouseSelect();
  const [page, setPage] = useState(1);
  const [q, setQ] = useState('');
  const [below, setBelow] = useState(params.get('belowReorder') === 'true');
  const list = useList(['levels'], '/inventory/levels', { page, q: q || undefined, warehouseId: w.wh || undefined, belowReorder: below ? 'true' : undefined, limit: 50 });
  return (
    <div>
      <PageHeader title="Stock levels" subtitle="Quantities in base units. Value uses weighted average cost." />
      <div className="card">
        <div className="flex flex-wrap items-center gap-2 border-b border-ink-100 p-3 dark:border-ink-800">
          <Input className="max-w-xs" placeholder="Search" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} />
          <Select className="max-w-[200px]" value={w.wh} onChange={(e) => w.setWh(e.target.value)} placeholder="All locations" options={w.options} />
          <Checkbox label="At or below reorder level" checked={below} onChange={setBelow} />
        </div>
        <DataTable rows={list.data?.data} loading={list.isLoading} error={list.error} page={page} total={list.data?.total} limit={50} onPage={setPage}
          columns={[
            { key: 'p', header: 'Product', render: (r: any) => <Link className="font-medium hover:underline" to={`/products/${r.productId}`}>{r.product.name}</Link> },
            { key: 'w', header: 'Location', render: (r: any) => w.name(r.warehouseId) },
            { key: 'q', header: 'On hand', className: 'num', render: (r: any) => <span className={r.product.reorderLevel && r.qty <= r.product.reorderLevel ? 'font-semibold text-red-600' : ''}>{qty(r.qty)} {r.product.baseUnit}</span> },
            { key: 'r', header: 'Reserved', className: 'num', render: (r: any) => qty(r.reserved) },
            { key: 'a', header: 'Available', className: 'num', render: (r: any) => qty(r.available) },
            { key: 't', header: 'In transit', className: 'num', render: (r: any) => qty(r.inTransit) },
            { key: 'c', header: 'Avg cost', className: 'num', render: (r: any) => money(r.avgCostCents) },
            { key: 'v', header: 'Value', className: 'num', render: (r: any) => money(r.valueCents) },
          ]} />
      </div>
    </div>
  );
}

export function MovementsPage() {
  const w = useWarehouseSelect();
  const [page, setPage] = useState(1);
  const [type, setType] = useState('');
  const list = useList(['movements'], '/inventory/movements', { page, type: type || undefined, warehouseId: w.wh || undefined, limit: 50 });
  return (
    <div>
      <PageHeader title="Stock movements" subtitle="Every stock change, who made it, when and why" />
      <div className="card">
        <div className="flex flex-wrap gap-2 border-b border-ink-100 p-3 dark:border-ink-800">
          <Select className="max-w-[200px]" value={type} onChange={(e) => setType(e.target.value)} placeholder="All types" options={['opening', 'purchase_receipt', 'sale', 'sale_return', 'supplier_return', 'adjustment', 'damage', 'wastage', 'expiry', 'transfer_out', 'transfer_in', 'stocktake', 'sync'].map((t) => ({ value: t, label: t.replace(/_/g, ' ') }))} />
          <Select className="max-w-[200px]" value={w.wh} onChange={(e) => w.setWh(e.target.value)} placeholder="All locations" options={w.options} />
        </div>
        <DataTable rows={list.data?.data} loading={list.isLoading} error={list.error} page={page} total={list.data?.total} limit={50} onPage={setPage}
          columns={[
            { key: 'at', header: 'When', render: (r: any) => dateTime(r.at) },
            { key: 'p', header: 'Product', render: (r: any) => r.productId?.name },
            { key: 'type', header: 'Type', render: (r: any) => <Badge tone={r.qty < 0 ? 'red' : 'green'}>{r.type.replace(/_/g, ' ')}</Badge> },
            { key: 'q', header: 'Qty', className: 'num', render: (r: any) => `${r.qty > 0 ? '+' : ''}${qty(r.qty)}` },
            { key: 'b', header: 'Balance', className: 'num', render: (r: any) => qty(r.balanceAfter) },
            { key: 'ref', header: 'Document', render: (r: any) => r.ref?.number ?? '—' },
            { key: 'u', header: 'By', render: (r: any) => r.userId?.name ?? 'system' },
            { key: 'reason', header: 'Reason', render: (r: any) => r.reason ?? '' },
          ]} />
      </div>
    </div>
  );
}

interface DraftLine { productId: string; name: string; qty: number; batchNo?: string; serials?: string; trackSerials?: boolean; trackBatches?: boolean }

function LinesEditor({ lines, setLines, signed }: { lines: DraftLine[]; setLines: (l: DraftLine[]) => void; signed?: boolean }) {
  return (
    <div className="space-y-2">
      <ProductPicker onPick={(p) => setLines([...lines, { productId: p._id, name: p.name, qty: signed ? -1 : 1, trackSerials: p.trackSerials, trackBatches: p.trackBatches }])} />
      {lines.map((l, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2">
          <span className="min-w-[160px] flex-1 text-sm">{l.name}</span>
          <Input className="w-28" type="number" step="any" value={l.qty} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, qty: Number(e.target.value) } : x)))} aria-label="Quantity" />
          {l.trackBatches && <Input className="w-28" placeholder="Batch" value={l.batchNo ?? ''} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, batchNo: e.target.value } : x)))} />}
          {l.trackSerials && <Input className="w-48" placeholder="Serials" value={l.serials ?? ''} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, serials: e.target.value } : x)))} />}
          <Button variant="ghost" onClick={() => setLines(lines.filter((_, j) => j !== i))} aria-label="Remove"><Icon name="x" className="h-4 w-4" /></Button>
        </div>
      ))}
      {signed && <p className="text-xs text-ink-500">Use negative quantities to remove stock and positive to add.</p>}
    </div>
  );
}

const toPayload = (lines: DraftLine[]) => lines.map((l) => ({ productId: l.productId, qty: l.qty, batchNo: l.batchNo || undefined, serials: l.serials ? l.serials.split(/[,\s]+/).filter(Boolean) : undefined }));

export function AdjustmentsPage() {
  const { can } = useAuth();
  const w = useWarehouseSelect();
  const qc = useQueryClient();
  const toast = useToast();
  const list = useList(['adjustments'], '/inventory/adjustments', { limit: 50 });
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ reason: 'damage', notes: '', approveNow: false });
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [error, setError] = useState<unknown>(null);
  const act = async (id: string, action: 'approve' | 'reject') => {
    try { await api(`/inventory/adjustments/${id}/${action}`, { body: {} }); qc.invalidateQueries({ queryKey: ['adjustments'] }); toast.success(`Adjustment ${action}d`); } catch (e) { toast.error(e); }
  };
  return (
    <div>
      <PageHeader title="Stock adjustments" subtitle="Damage, wastage, expiry and corrections require approval" actions={<Button onClick={() => setOpen(true)}><Icon name="plus" className="h-4 w-4" />New adjustment</Button>} />
      <div className="card">
        <DataTable rows={list.data?.data} loading={list.isLoading} error={list.error}
          columns={[
            { key: 'n', header: 'Number', render: (r: any) => r.number },
            { key: 'd', header: 'Date', render: (r: any) => dateTime(r.createdAt) },
            { key: 'w', header: 'Location', render: (r: any) => w.name(r.warehouseId) },
            { key: 'r', header: 'Reason', render: (r: any) => r.reason },
            { key: 'l', header: 'Lines', render: (r: any) => r.lines.length },
            { key: 's', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
            { key: 'a', header: '', render: (r: any) => r.status === 'pending' && can('inventory.adjust.approve') ? <div className="flex gap-1"><Button size="sm" onClick={() => act(r._id, 'approve')}>Approve</Button><Button size="sm" variant="secondary" onClick={() => act(r._id, 'reject')}>Reject</Button></div> : null },
          ]} />
      </div>
      <Modal open={open} onClose={() => setOpen(false)} title="New stock adjustment" size="lg" footer={<><Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button><Button disabled={!lines.length} onClick={async () => {
        try { await api('/inventory/adjustments', { body: { warehouseId: w.wh || w.defaultId, ...form, lines: toPayload(lines) }, idempotencyKey: newRequestId() }); setOpen(false); setLines([]); qc.invalidateQueries({ queryKey: ['adjustments'] }); toast.success('Adjustment saved'); } catch (e) { setError(e); }
      }}>Save</Button></>}>
        <div className="mb-3 grid gap-3 sm:grid-cols-3">
          <Field label="Location"><Select value={w.wh || w.defaultId} onChange={(e) => w.setWh(e.target.value)} options={w.options} /></Field>
          <Field label="Reason"><Select value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} options={['correction', 'damage', 'wastage', 'expiry', 'theft', 'other'].map((x) => ({ value: x, label: x }))} /></Field>
          <Field label="Notes"><Input value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} /></Field>
        </div>
        <LinesEditor lines={lines} setLines={setLines} signed />
        {can('inventory.adjust.approve') && <div className="mt-3"><Checkbox label="Approve and post now" checked={form.approveNow} onChange={(v) => setForm({ ...form, approveNow: v })} /></div>}
        <div className="mt-3"><ErrorBox error={error} /></div>
      </Modal>
    </div>
  );
}

export function TransfersPage() {
  const { me, can } = useAuth();
  const w = useWarehouseSelect();
  const qc = useQueryClient();
  const toast = useToast();
  const list = useList(['transfers'], '/inventory/transfers', { limit: 50 });
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [error, setError] = useState<unknown>(null);
  const needsApproval = Boolean(me?.tenant.checkoutRules?.transfers?.approvalRequired);
  const act = async (id: string, action: string) => {
    try { await api(`/inventory/transfers/${id}/${action}`, { body: {} }); qc.invalidateQueries({ queryKey: ['transfers'] }); toast.success('Updated'); } catch (e) { toast.error(e); }
  };
  return (
    <div>
      <PageHeader title="Stock transfers" actions={<Button onClick={() => setOpen(true)}><Icon name="plus" className="h-4 w-4" />New transfer</Button>} />
      <div className="card">
        <DataTable rows={list.data?.data} loading={list.isLoading} error={list.error}
          columns={[
            { key: 'n', header: 'Number', render: (r: any) => r.number },
            { key: 'f', header: 'From', render: (r: any) => w.name(r.fromWarehouseId) },
            { key: 't', header: 'To', render: (r: any) => w.name(r.toWarehouseId) },
            { key: 'l', header: 'Lines', render: (r: any) => r.lines.length },
            { key: 's', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
            { key: 'a', header: '', render: (r: any) => r.status === 'draft' ? (
              <div className="flex justify-end gap-1">
                {needsApproval && !r.approvedAt && can('inventory.adjust.approve') && <Button size="sm" variant="secondary" onClick={() => act(r._id, 'approve')}>Approve</Button>}
                {needsApproval && !r.approvedAt && !can('inventory.adjust.approve') ? <Badge tone="amber">waiting for approval</Badge> : <Button size="sm" onClick={() => act(r._id, 'dispatch')}>Dispatch</Button>}
              </div>
            ) : r.status === 'in_transit' ? <Button size="sm" onClick={() => act(r._id, 'receive')}>Receive all</Button> : null },
          ]} />
      </div>
      <Modal open={open} onClose={() => setOpen(false)} title="New transfer" size="lg" footer={<><Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button><Button disabled={!from || !to || !lines.length} onClick={async () => {
        try { await api('/inventory/transfers', { body: { fromWarehouseId: from, toWarehouseId: to, lines: lines.map((l) => ({ productId: l.productId, qty: l.qty })), dispatchNow: true } }); setOpen(false); setLines([]); qc.invalidateQueries({ queryKey: ['transfers'] }); } catch (e) { setError(e); }
      }}>Dispatch</Button></>}>
        <div className="mb-3 grid gap-3 sm:grid-cols-2">
          <Field label="From"><Select value={from} onChange={(e) => setFrom(e.target.value)} placeholder="Select" options={w.options} /></Field>
          <Field label="To"><Select value={to} onChange={(e) => setTo(e.target.value)} placeholder="Select" options={w.options} /></Field>
        </div>
        <LinesEditor lines={lines} setLines={setLines} />
        <div className="mt-3"><ErrorBox error={error} /></div>
      </Modal>
    </div>
  );
}

export function StocktakesPage() {
  const w = useWarehouseSelect();
  const qc = useQueryClient();
  const toast = useToast();
  const list = useQuery({ queryKey: ['stocktakes'], queryFn: () => api<{ data: any[] }>('/inventory/stocktakes').then((r) => r.data) });
  const [selected, setSelected] = useState<string | null>(null);
  return (
    <div>
      <PageHeader title="Stocktaking" subtitle="Counts are compared to a snapshot taken when the count starts" actions={<div className="flex gap-2"><Select value={w.wh || w.defaultId} onChange={(e) => w.setWh(e.target.value)} options={w.options} /><Button onClick={async () => { try { const r = await api<{ data: any }>('/inventory/stocktakes', { body: { warehouseId: w.wh || w.defaultId } }); qc.invalidateQueries({ queryKey: ['stocktakes'] }); setSelected(r.data._id); } catch (e) { toast.error(e); } }}>Start count</Button></div>} />
      <div className="card">
        <DataTable rows={list.data} loading={list.isLoading} error={list.error} onRowClick={(r: any) => setSelected(r._id)}
          columns={[
            { key: 'n', header: 'Number', render: (r: any) => r.number },
            { key: 'w', header: 'Location', render: (r: any) => w.name(r.warehouseId) },
            { key: 'd', header: 'Started', render: (r: any) => dateTime(r.createdAt) },
            { key: 's', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
          ]} />
      </div>
      {selected && <StocktakeModal id={selected} onClose={() => { setSelected(null); qc.invalidateQueries({ queryKey: ['stocktakes'] }); }} />}
    </div>
  );
}

function StocktakeModal({ id, onClose }: { id: string; onClose: () => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const { can, me } = useAuth();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['stocktake', id], queryFn: () => api<{ data: any }>(`/inventory/stocktakes/${id}`).then((r) => r.data) });
  const [counts, setCounts] = useState<Record<string, string>>({});
  const [priceUpdates, setPriceUpdates] = useState<Record<string, number | null>>({});
  const [wholesalePriceUpdates, setWholesalePriceUpdates] = useState<Record<string, number | null>>({});
  const [filter, setFilter] = useState('');
  const wholesaleEnabled = Boolean(me?.tenant.checkoutRules?.pricing.wholesaleAtTill);
  if (!q.data) return <Modal open onClose={onClose} title="Stocktake"><Loading /></Modal>;
  const st = q.data;
  const save = async () => {
    const entries = Object.entries(counts).filter(([, v]) => v !== '').map(([productId, v]) => ({ productId, countedQty: Number(v) }));
    const changedPriceIds = new Set([...Object.keys(priceUpdates), ...Object.keys(wholesalePriceUpdates)]);
    await Promise.all([...changedPriceIds].map((productId) => {
      const prices: { retail?: number | null; wholesale?: number | null } = {};
      if (Object.prototype.hasOwnProperty.call(priceUpdates, productId)) prices.retail = priceUpdates[productId];
      if (Object.prototype.hasOwnProperty.call(wholesalePriceUpdates, productId)) prices.wholesale = wholesalePriceUpdates[productId];
      return api(`/products/${productId}/prices`, { method: 'PATCH', body: { prices } });
    }));
    if (changedPriceIds.size) {
      await qc.invalidateQueries({ queryKey: ['products'] });
      await qc.invalidateQueries({ queryKey: ['catalog-stats'] });
    }
    if (entries.length) await api(`/inventory/stocktakes/${id}/counts`, { method: 'PATCH', body: { counts: entries } });
    await q.refetch();
    setCounts({});
    setPriceUpdates({});
    setWholesalePriceUpdates({});
  };
  const printBlankCountSheet = async () => {
    try {
      await printHtmlString(stocktakeCountSheetHtml(st, me?.tenant.name ?? 'Afey POS'));
    } catch (error) {
      toast.error(error);
    }
  };
  return (
    <Modal open onClose={onClose} title={`Stocktake ${st.number}`} size="xl" footer={st.status === 'counting' ? <><Button variant="secondary" onClick={() => void printBlankCountSheet()} title="Print on paper or choose Save as PDF"><Icon name="printer" className="h-4 w-4" />Print count sheet</Button><Button variant="secondary" onClick={() => save().then(() => toast.success('Counts saved')).catch(toast.error)}>Save counts</Button><Button onClick={async () => {
      if (!(await confirm({ title: 'Post stocktake?', message: 'Variances will be posted as stock adjustments. Uncounted items are left unchanged.', confirmLabel: 'Post' }))) return;
      try { await save(); const r = await api<{ data: any }>(`/inventory/stocktakes/${id}/post`, { body: {} }); toast.success(`Posted ${r.data.variances.length} variances`); onClose(); } catch (e) { toast.error(e); }
    }}>Post variances</Button></> : undefined}>
      {st.status === 'counting' && <p className="mb-2 text-xs text-ink-500">Print a blank count sheet for manual counting. In the print dialog, choose Save as PDF to keep a PDF copy. Enter the counts here later.</p>}
      <Input className="mb-2 max-w-xs" placeholder="Filter" value={filter} onChange={(e) => setFilter(e.target.value)} />
      <table className="min-w-full text-sm"><thead><tr><th className="th">Product</th><th className="th num">Retail price</th>{wholesaleEnabled && <th className="th num">Wholesale price</th>}<th className="th num">Expected</th><th className="th num">Counted</th><th className="th num">Variance</th></tr></thead>
        <tbody>{st.lines.filter((l: any) => !filter || l.productId?.name?.toLowerCase().includes(filter.toLowerCase()) || l.productId?.sku === filter).map((l: any) => {
          // Each line is keyed by its own product, so a count goes to that product only.
          const pid = String(l.productId?._id ?? l.productId);
          const counted = counts[pid] ?? (l.countedQty ?? '');
          const v = counted === '' ? null : Number(counted) - l.expectedQty;
          const currentRetail = Object.prototype.hasOwnProperty.call(priceUpdates, pid) ? priceUpdates[pid] : l.productId?.prices?.retail ?? null;
          const currentWholesale = Object.prototype.hasOwnProperty.call(wholesalePriceUpdates, pid) ? wholesalePriceUpdates[pid] : l.productId?.prices?.wholesale ?? null;
          return <tr key={pid}><td className="td">{l.productId?.name ? <>{l.productId.name} <span className="text-ink-500">{l.productId.sku}</span></> : <span className="text-ink-500">Product no longer exists</span>}</td>
            <td className="td num">{st.status === 'counting' && can('prices.manage') && l.productId?._id
              ? <MoneyInput className="ml-auto w-28 text-right" value={currentRetail} aria-label={`Retail price ${l.productId.name}`} onChange={(value) => setPriceUpdates((current) => ({ ...current, [pid]: value }))} />
              : money(l.productId?.prices?.retail)}</td>
            {wholesaleEnabled && <td className="td num">{st.status === 'counting' && can('prices.manage') && l.productId?._id
              ? <MoneyInput className="ml-auto w-28 text-right" value={currentWholesale} aria-label={`Wholesale price ${l.productId.name}`} onChange={(value) => setWholesalePriceUpdates((current) => ({ ...current, [pid]: value }))} />
              : l.productId?.prices?.wholesale == null ? '—' : money(l.productId.prices.wholesale)}</td>}
            <td className="td num">{qty(l.expectedQty)}</td>
            <td className="td num">{st.status === 'counting' ? <Input className="ml-auto w-24 text-right" inputMode="decimal" aria-label={`Counted ${l.productId?.name ?? ''}`.trim()} value={counted} onChange={(e) => setCounts({ ...counts, [pid]: e.target.value })} /> : qty(l.countedQty)}</td>
            <td className={`td num ${v && v < 0 ? 'text-red-600' : v ? 'text-amber-600' : ''}`}>{v === null ? '' : qty(v)}</td></tr>;
        })}</tbody></table>
    </Modal>
  );
}

function stocktakeCountSheetHtml(st: any, businessName: string) {
  const escape = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, (char) => char === '&' ? '&amp;' : char === '<' ? '&lt;' : char === '>' ? '&gt;' : char === '"' ? '&quot;' : '&#39;');
  const rows = (st.lines ?? []).map((line: any) => {
    const product = line.productId;
    return `<tr><td>${escape(product?.name ?? 'Product no longer exists')}</td><td>${escape(product?.sku ?? '')}</td><td>${escape(product?.baseUnit ?? '')}</td><td class="num">${escape(qty(line.expectedQty))}</td><td class="write"></td><td class="write"></td></tr>`;
  }).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Stocktake ${escape(st.number)} count sheet</title><style>
    @page{size:A4 portrait;margin:12mm}@page{@bottom-right{content:"Page " counter(page) " of " counter(pages);font:9px Arial;color:#666}}
    *{box-sizing:border-box}body{font:10px Arial,sans-serif;color:#17202b;margin:0}h1{font-size:19px;margin:0 0 4px}.business{font-size:12px;font-weight:700;margin-bottom:12px}.meta{display:flex;gap:24px;margin:12px 0 16px;font-size:10px}.line{display:inline-block;min-width:140px;border-bottom:1px solid #555;height:14px;vertical-align:bottom}.hint{font-size:9px;color:#444;margin-bottom:10px}table{width:100%;border-collapse:collapse;table-layout:fixed}thead{display:table-header-group}th,td{border:1px solid #68717c;padding:6px 5px;vertical-align:middle}th{background:#eef1f4;text-align:left;font-size:9px;text-transform:uppercase}td{height:30px}.num{text-align:right;width:12%}th:nth-child(2),td:nth-child(2){width:13%}th:nth-child(3),td:nth-child(3){width:10%}th:nth-child(5),td:nth-child(5){width:16%}th:nth-child(6),td:nth-child(6){width:18%}.write{height:30px}tr{break-inside:avoid;page-break-inside:avoid}.signatures{display:flex;gap:28px;margin-top:18px;font-size:10px}.signatures .line{min-width:120px}
    </style></head><body><div class="business">${escape(businessName)}</div><h1>Stocktake count sheet</h1><div class="meta"><span>Stocktake: <strong>${escape(st.number)}</strong></span><span>Started: ${escape(new Date(st.createdAt).toLocaleDateString())}</span><span>Warehouse: ${escape(String(st.warehouseId ?? ''))}</span></div><div class="hint">Write the physical quantity counted in the Counted column. Enter it in this stocktake in Afey POS when you return.</div><table><thead><tr><th>Product</th><th>SKU</th><th>Unit</th><th class="num">Expected</th><th>Counted</th><th>Notes</th></tr></thead><tbody>${rows}</tbody></table><div class="signatures"><span>Counted by <span class="line"></span></span><span>Date <span class="line"></span></span><span>Checked by <span class="line"></span></span></div></body></html>`;
}

const escHtml = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const unitLine = (r: LabelRow) => `Unit: ${r.factor === 1 ? (r.unitName || r.unitCode || r.p.baseUnit) : `${r.unitName} · ${r.factor} ${r.p.baseUnit}`}`;

type LabelSize = 'standard' | 'half' | 'compact';
type LabelOutput = 'sticker' | 'shelf' | 'sheet';
type LabelDesign = 'supermarket' | 'medicine' | 'clean';
type LabelColor = 'red' | 'blue' | 'green' | 'black';
type LabelFields = { name: boolean; description: boolean; price: boolean; wasPrice: boolean; barcode: boolean; sku: boolean; unit: boolean; caseQty: boolean; batchExpiry: boolean };
type LabelSheetPosition = { x: number; y: number };
type SavedLabelTemplate = { _id?: string; name: string; category: 'sticky' | 'promo' | 'wholesale'; widthMm: number; heightMm: number; mediaType: 'thermal_roll' | 'thermal_gap' | 'cardstock' | 'sheet'; design: LabelDesign; color: string; fields: LabelFields; headline: string; sheetOrientation: 'portrait' | 'landscape'; sheetPositions?: LabelSheetPosition[] };
const DEFAULT_LABEL_FIELDS: LabelFields = { name: true, description: false, price: true, wasPrice: false, barcode: true, sku: true, unit: true, caseQty: false, batchExpiry: false };

function sheetDimensions(template: Pick<SavedLabelTemplate, 'sheetOrientation'>) {
  return template.sheetOrientation === 'landscape' ? { width: 297, height: 210 } : { width: 210, height: 297 };
}

/** Fills an A4 page with evenly spaced tag slots; custom positions can then be dragged in the designer. */
function defaultSheetPositions(template: Pick<SavedLabelTemplate, 'widthMm' | 'heightMm' | 'sheetOrientation'>): LabelSheetPosition[] {
  const page = sheetDimensions(template), margin = 5, gap = 3;
  const columns = Math.max(1, Math.floor((page.width - margin * 2 + gap) / (template.widthMm + gap)));
  const rows = Math.max(1, Math.floor((page.height - margin * 2 + gap) / (template.heightMm + gap)));
  return Array.from({ length: Math.min(40, columns * rows) }, (_, i) => ({ x: margin + (i % columns) * (template.widthMm + gap), y: margin + Math.floor(i / columns) * (template.heightMm + gap) }));
}

function sheetPositionsOf(template: SavedLabelTemplate): LabelSheetPosition[] {
  const page = sheetDimensions(template);
  const maxX = Math.max(0, page.width - template.widthMm), maxY = Math.max(0, page.height - template.heightMm);
  const positions = template.sheetPositions?.length ? template.sheetPositions : defaultSheetPositions(template);
  return positions.slice(0, 40).map((p) => ({ x: Math.min(maxX, Math.max(0, Number(p.x) || 0)), y: Math.min(maxY, Math.max(0, Number(p.y) || 0)) }));
}

/** Adhesive barcode labels or a styled price tag printed on ordinary 58/80 mm receipt paper. */
function labelsHtml(rows: LabelRow[], opts: { preview?: boolean; size?: LabelSize; output?: LabelOutput; design?: LabelDesign; color?: LabelColor; paperWidth?: 58 | 80; offerPercent?: number; offerName?: string; widthMm?: number; heightMm?: number; fields?: LabelFields; headline?: string } = {}) {
  const size = opts.size ?? 'standard';
  const output = opts.output ?? 'sticker';
  const design = opts.design ?? 'supermarket';
  const accent = ({ red: '#d8292f', blue: '#1681d2', green: '#16824b', black: '#202b37', purple: '#7c3aed', yellow: '#eab308' } as Record<string, string>)[opts.color ?? 'red'];
  const printRows = (r: LabelRow) => Array.from({ length: opts.preview ? 1 : r.copies }, () => r);
  if (output === 'shelf') {
    const width = opts.widthMm ?? opts.paperWidth ?? 58;
    const height = opts.heightMm ?? 40;
    const body = rows.flatMap((r) => printRows(r).map(() => {
      const offer = Number(opts.offerPercent) > 0;
      const sale = offer ? Math.round(r.priceCents * (1 - Number(opts.offerPercent) / 100)) : r.priceCents;
      const barcode = /^[\x20-\x7e]+$/.test(r.code!) ? labelBarcodeSvg(r.code!, { heightMm: 9, maxWidthMm: width - 8 }) : '';
      const info = [r.p.sku, r.p.attributes?.department, unitLine(r)].filter(Boolean).join(' · ');
      return `<article class="tag ${design}">${offer ? `<header><b>${escHtml(opts.offerName || 'SPECIAL OFFER')}</b><span>OFFER</span></header>` : ''}<main><div class="name">${escHtml(r.p.name)}</div><div class="info">${escHtml(info)}</div><div class="pricebox">${offer ? `<del>${money(r.priceCents)}</del>` : ''}<strong>${money(sale)}</strong>${r.unitCode ? `<small>per ${escHtml(r.unitCode)}</small>` : ''}</div></main><section class="barcode">${barcode}<div>${escHtml(r.code!)}</div></section></article>`;
    })).join('');
    const tagStyle = `.tag{width:${width}mm;height:40mm;box-sizing:border-box;border:.7mm solid ${accent};border-radius:1mm;padding:1mm 1.5mm;display:flex;flex-direction:column;justify-content:flex-start;gap:.8mm;overflow:hidden;color:#111;background:#fff;font-family:Arial,sans-serif}.tag header{background:${accent};color:#fff;margin:-1mm -1.5mm 0;padding:.8mm 1.5mm;display:flex;justify-content:space-between;align-items:center;font-size:9px}.tag main{display:grid;grid-template-columns:1fr auto;gap:.7mm;align-items:center}.tag .name{font-size:12px;font-weight:700;line-height:1.05;max-height:8mm;overflow:hidden}.tag .info{font-size:7px;color:#333;grid-column:1}.tag .pricebox{grid-column:2;grid-row:1/3;background:#fff3a5;border-left:.7mm solid ${accent};padding:.7mm 1.2mm;text-align:center;display:flex;flex-direction:column;min-width:20mm}.tag .pricebox strong{font-size:17px;line-height:1.05}.tag .pricebox del{font-size:8px;color:#555}.tag .pricebox small{font-size:6px}.tag .barcode{height:12mm;text-align:center;font:6px monospace;line-height:1}.tag .barcode svg{height:10mm;max-height:10mm;margin:0 auto}.tag .barcode div{white-space:nowrap}.tag.medicine{border-color:${opts.color === 'red' ? '#16824b' : accent}}.tag.medicine header{background:${opts.color === 'red' ? '#16824b' : accent}}.tag.clean{border-width:.4mm;border-radius:0}.tag.clean header{background:#fff;color:${accent};border-bottom:.5mm solid ${accent}}`;
    const style = `@page{size:${width}mm 40mm;margin:0}*{box-sizing:border-box}body{margin:0;font:10px Arial,sans-serif;${opts.preview ? 'background:#e9ebee;display:flex;flex-wrap:wrap;gap:8px;padding:8px' : ''}}.tag{${opts.preview ? 'box-shadow:0 1px 3px #0003;border-radius:4px' : 'page-break-after:always'}}${tagStyle}`;
    return `<!doctype html><html><head><meta charset="utf-8"><title>Shelf price tags</title><style>${style}</style></head><body>${body}</body></html>`;
  }
  const width = size === 'compact' ? 30 : 50;
  const height = size === 'half' ? 15 : size === 'compact' ? 20 : 30;
  const barHeight = size === 'half' ? 5 : size === 'compact' ? 9 : 10;
  const barcodeWidth = size === 'compact' ? 28.7 : 46;
  const body = rows.flatMap((r) => printRows(r).map(() => {
    const offer = Number(opts.offerPercent) > 0;
    const sale = offer ? Math.round(r.priceCents * (1 - Number(opts.offerPercent) / 100)) : r.priceCents;
    const svg = /^[\x20-\x7e]+$/.test(r.code!) ? labelBarcodeSvg(r.code!, { heightMm: barHeight, maxWidthMm: barcodeWidth }) : '<div class="barcode-error">Unsupported barcode characters</div>';
    const unit = unitLine(r) ? `<div class="u">${escHtml(unitLine(r))}</div>` : '';
    const one = `<div class="l ${design}"><div class="n">${escHtml(offer ? `${opts.offerName || 'OFFER'} · ${r.p.name}` : r.p.name)}</div>${unit}<div class="p">${offer ? `<del>${money(r.priceCents)}</del> ` : ''}${money(sale)}</div>${svg}<div class="c">${escHtml(r.code!)}</div></div>`;
    return one;
  })).join('');
  const compactStyle = size === 'half'
    ? '.l{display:flex;flex-direction:column;justify-content:center;gap:.15mm;padding:.5mm}.n{font-size:6px;line-height:1.05}.u{font-size:5px;line-height:1;font-weight:600;text-transform:uppercase}.p{font-size:9px;line-height:1.05;font-weight:700}svg{height:5mm;margin:0 auto;flex:none}.c{font-size:5px;line-height:1}'
    : size === 'compact'
      ? '.l{display:flex;flex-direction:column;justify-content:center;gap:.25mm;padding:.6mm}.n{font-size:7px;line-height:1.05}.u{font-size:5px;line-height:1;font-weight:600;text-transform:uppercase}.p{font-size:9px;line-height:1.05;font-weight:700}svg{height:9mm;margin:0 auto;flex:none}.c{font-size:5px;line-height:1}'
      : '.l{padding:1mm}.n{font-size:10px;line-height:1.05}.u{font-size:7px;font-weight:600;text-transform:uppercase}.p{font-size:14px;font-weight:700;line-height:1.05}svg{height:10mm;margin:0 auto;flex:none}.c{font-size:7px;line-height:1}';
  const style = `@page{size:${width}mm ${height}mm;margin:0}body{margin:0;font:10px sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact;${opts.preview ? 'background:#e9ebee;display:flex;flex-wrap:wrap;gap:8px;padding:8px' : ''}}.l{width:${width}mm;height:${height}mm;box-sizing:border-box;border:.4mm solid ${accent};${opts.preview ? 'background:#fff;border-radius:4px;box-shadow:0 1px 3px #0003' : 'page-break-after:always;break-after:page'};text-align:center;overflow:hidden}${compactStyle}.n{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}svg{display:block;max-width:none}.c{white-space:nowrap}.barcode-error{color:#b91c1c;font-size:7px}.l.medicine{border-color:${accent};border-width:.7mm}.l.clean{border-radius:0}.l.supermarket{border-radius:1mm;background:linear-gradient(180deg,${accent} 0 .6mm,#fff .6mm)}`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>Labels</title><style>${style}</style></head><body>${body}</body></html>`;
}

function templateLabelsHtml(rows: LabelRow[], template: SavedLabelTemplate, preview = false, offerPercent = 0) {
  const fields = { ...DEFAULT_LABEL_FIELDS, ...template.fields };
  const colors: Record<string, string> = { red: '#dc2626', blue: '#2563eb', green: '#059669', black: '#1f2937', purple: '#7c3aed', yellow: '#eab308' };
  const color = colors[template.color] ?? colors.blue!;
  const itemTags = rows.flatMap((r) => Array.from({ length: preview ? 1 : r.copies }, () => {
    const salePrice = offerPercent > 0 ? Math.round(r.priceCents * (1 - offerPercent / 100)) : r.priceCents;
    const barcode = fields.barcode && r.code && /^[\x20-\x7e]+$/.test(r.code) ? labelBarcodeSvg(r.code, { heightMm: Math.min(10, template.heightMm / 3), maxWidthMm: template.widthMm - 4 }) : '';
    const batch = fields.batchExpiry ? [r.batchNo, r.expiry ? `EXP ${r.expiry}` : ''].filter(Boolean).join(' · ') : '';
    const packInfo = r.factor > 1 ? `${r.factor} ${r.p.baseUnit} per ${r.unitName}` : '';
    const info = [fields.sku ? r.p.sku : '', fields.caseQty ? packInfo : '', batch].filter(Boolean).join(' · ');
    const unit = fields.unit ? unitLine(r) : '';
    const price = fields.price ? `${offerPercent > 0 && fields.wasPrice ? `<del>${money(r.priceCents)}</del>` : ''}<b class="price">${money(salePrice)}</b>` : '';
    const heading = template.category === 'promo' ? template.headline : template.category === 'wholesale' ? 'WHOLESALE' : '';
    const description = fields.description && r.p.description ? `<small class="description">${escHtml(String(r.p.description).slice(0, 180))}</small>` : '';
    return `<article class="tag">${heading ? `<header><strong>${escHtml(heading)}</strong>${offerPercent > 0 ? '<span>SALE</span>' : ''}</header>` : ''}<main>${fields.name ? `<strong class="name">${escHtml(r.p.name)}</strong>` : ''}${description}${unit ? `<small class="unit">${escHtml(unit)}</small>` : ''}${info ? `<small class="info">${escHtml(info)}</small>` : ''}${price ? `<div class="priceRow">${price}</div>` : ''}${barcode ? `<div class="barcode">${barcode}<small>${escHtml(r.code!)}</small></div>` : ''}</main></article>`;
  }));
  const items = itemTags.join('');
  const baseStyle = `*{box-sizing:border-box}html,body{margin:0;padding:0}body{font:10px Arial,sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact}header{flex:none;padding:1mm 1.5mm;background:${template.design === 'clean' ? '#fff' : color};color:${template.design === 'clean' ? color : '#fff'};font-size:8px;line-height:1.1;border-bottom:.25mm solid ${color};white-space:nowrap;overflow:hidden;display:flex;justify-content:space-between;gap:1mm}header span{background:#dc2626;color:#fff;padding:0 .8mm}.tag main{flex:1;min-height:0;padding:1.2mm 1.5mm;display:flex;flex-direction:column;align-items:stretch;justify-content:flex-start;gap:.7mm;text-align:left}.name{font-size:11px;font-weight:700;line-height:1.05;max-height:2.1em;overflow:hidden}.description{font-size:7px;line-height:1.1;color:#555;max-height:2.2em;overflow:hidden}.unit{font-size:7px;font-weight:600;line-height:1.05;color:#333;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.info{font-size:6px;line-height:1.05;color:#555;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.priceRow{display:flex;align-items:baseline;justify-content:flex-end;gap:1.5mm;margin-top:auto;line-height:1}.price{font-size:19px;color:${offerPercent > 0 ? '#dc2626' : color};line-height:1}.priceRow del{font-size:8px;color:#555}.barcode{align-self:flex-start;text-align:left;line-height:1;margin-top:.8mm}.barcode svg{display:block;height:auto;max-height:${Math.min(10, template.heightMm / 3)}mm;max-width:${template.widthMm - 4}mm;width:auto}.barcode small{display:block;margin-top:.2mm;font:6px monospace;white-space:nowrap}.tag{overflow:hidden;background:#fff;color:#111;display:flex;flex-direction:column;border:.35mm solid ${template.design === 'clean' ? color : '#64748b'};border-radius:${template.design === 'clean' ? '0' : '1mm'}}`;
  if (template.mediaType === 'sheet') {
    const page = sheetDimensions(template), positions = sheetPositionsOf(template);
    const pages: string[] = [];
    for (let start = 0; start < itemTags.length; start += Math.max(1, positions.length)) {
      const cells = itemTags.slice(start, start + positions.length).map((item, i) => `<div class="slot" style="left:${positions[i]!.x}mm;top:${positions[i]!.y}mm">${item}</div>`).join('');
      pages.push(`<section class="sheet">${cells}</section>`);
    }
    const style = `@page{size:${page.width}mm ${page.height}mm;margin:0}${baseStyle}.sheet{position:relative;width:${page.width}mm;height:${page.height}mm;overflow:hidden;background:#fff;page-break-after:always;break-after:page}.sheet:last-child{page-break-after:auto;break-after:auto}.slot{position:absolute;width:${template.widthMm}mm;height:${template.heightMm}mm;overflow:hidden}.slot>.tag{width:100%;height:100%}@media screen{body{background:#e8edf3;padding:${preview ? '0' : '8mm'}}.sheet{margin:${preview ? '0' : '0 auto 8mm'};transform:${preview ? `scale(${page.width > page.height ? '.33' : '.48'})` : 'none'};transform-origin:top left;box-shadow:0 1px 8px #0003}}`;
    return `<!doctype html><html><head><meta charset="utf-8"><title>${escHtml(template.name)}</title><style>${style}</style></head><body>${pages.join('')}</body></html>`;
  }
  const style = `@page{size:${template.widthMm}mm ${template.heightMm}mm;margin:0}${baseStyle}.tag{width:${template.widthMm}mm;height:${template.heightMm}mm;page-break-after:always;break-after:page}@media screen{body{background:#eef2f7;display:flex;flex-wrap:wrap;align-content:flex-start;gap:10px;padding:10px}.tag{border-radius:4px;box-shadow:0 1px 3px #0003}}`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escHtml(template.name)}</title><style>${style}</style></head><body>${items}</body></html>`;
}

type PrinterChoice = { id: string; label: string; group: string; via: 'browser' | 'bridge' | 'bridge-system' | 'server' | 'device'; name?: string; language?: 'zpl' | 'tspl' };

/**
 * Side panel to choose the printer and print the labels there: the print window on this PC, a printer through the
 * device bridge on this PC, a printer installed on the Afey POS computer, or a network label printer.
 */
function PrintLabelsPanel({ rows, onClose, canApplyOffer, canManageProducts, onBarcodeAlias, template, initialSize }: { rows: LabelRow[]; onClose: () => void; canApplyOffer: boolean; canManageProducts: boolean; onBarcodeAlias: (key: string, code: string) => void; template?: SavedLabelTemplate; initialSize?: LabelSize }) {
  const toast = useToast();
  const choices = useQuery({
    queryKey: ['label-printers'],
    queryFn: async () => {
      const list: PrinterChoice[] = [{ id: 'browser', label: 'Print window on this computer', group: 'This computer', via: 'browser' }];
      if (bridgeConfigured()) {
        const b = await bridge<{ configured: Record<string, unknown>; system: { name: string; default?: boolean }[] }>('/printers', undefined, 6000).catch(() => null);
        for (const name of Object.keys(b?.configured ?? {})) list.push({ id: `bridge:${name}`, label: `${name} (device bridge)`, group: 'This computer', via: 'bridge', name });
        for (const p of b?.system ?? []) list.push({ id: `bridge-system:${p.name}`, label: `${p.name}${p.default ? ' (default)' : ''}`, group: 'This computer', via: 'bridge-system', name: p.name });
      }
      const local = await api<{ data: { available: boolean; printers: { name: string }[] } }>('/hardware/printers/local').then((r) => r.data).catch(() => null);
      for (const p of local?.available ? local.printers : []) list.push({ id: `server:${p.name}`, label: p.name, group: 'Afey POS computer', via: 'server', name: p.name });
      const devices = await api<{ data: { _id: string; name: string; serverCanPrint: boolean; language: string }[] }>('/hardware/label-printers').then((r) => r.data).catch(() => []);
      for (const d of devices.filter((x) => x.serverCanPrint)) list.push({ id: `device:${d._id}`, label: d.name, group: 'Network label printers', via: 'device', name: d._id, language: d.language === 'tspl' ? 'tspl' : 'zpl' });
      return list;
    },
  });
  const saved = (() => { try { return JSON.parse(localStorage.getItem('afey.labelPrinter') ?? '{}'); } catch { return {}; } })();
  const [choiceId, setChoiceId] = useState<string>(saved.id ?? 'browser');
  const [language, setLanguage] = useState<'zpl' | 'tspl'>(saved.language ?? 'zpl');
  const [size, setSize] = useState<LabelSize>(() => initialSize ?? (template?.widthMm === 30 && template.heightMm === 20 ? 'compact' : template?.widthMm === 50 && template.heightMm === 15 ? 'half' : saved.size === 'half' || saved.size === 'compact' ? saved.size : 'standard'));
  const [output, setOutput] = useState<LabelOutput>(template?.mediaType === 'sheet' ? 'sheet' : template?.mediaType === 'thermal_roll' ? 'shelf' : 'sticker');
  const [design, setDesign] = useState<LabelDesign>(template?.design ?? 'supermarket');
  const [color, setColor] = useState<LabelColor>((template?.color === 'blue' || template?.color === 'green' || template?.color === 'black' ? template.color : 'red'));
  const [paperWidth, setPaperWidth] = useState<58 | 80>(template?.widthMm === 80 ? 80 : 58);
  const [offer, setOffer] = useState(false);
  const [offerName, setOfferName] = useState('Special offer');
  const [offerPercent, setOfferPercent] = useState('10');
  const [offerEndsAt, setOfferEndsAt] = useState(() => new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 16));
  const [promotionApplied, setPromotionApplied] = useState(false);
  const [applyingOffer, setApplyingOffer] = useState(false);
  const [creatingShortCodes, setCreatingShortCodes] = useState(false);
  const [shortCodeError, setShortCodeError] = useState(false);
  const shortCodeAttempts = useRef(new Set<string>());
  const [state, setState] = useState<{ state: 'printing' | 'done' | 'browser' | 'failed'; message?: string } | null>(null);
  const list = choices.data ?? [];
  const choice = list.find((c) => c.id === choiceId) ?? list[0];
  const direct = choice && choice.via !== 'browser';
  // Raw ZPL/TSPL output has a fixed layout and cannot honor saved template fields, colors or spacing.
  // Keep A4 sheets and saved-template print on the browser path so the printout matches the displayed design.
  const printTemplate = template ?? (output === 'sheet' ? { name: 'A4 Shelf Price Tags', category: 'sticky', widthMm: 60, heightMm: 40, mediaType: 'sheet', design, color, fields: DEFAULT_LABEL_FIELDS, headline: '', sheetOrientation: 'portrait' } as SavedLabelTemplate : undefined);
  const templateBrowserOnly = Boolean(printTemplate);
  const total = rows.reduce((a, r) => a + r.copies, 0);
  const groups = [...new Set(list.map((c) => c.group))];
  const pct = Math.max(0, Math.min(90, Number(offerPercent) || 0));
  const offerPrice = (price: number) => Math.max(0, Math.round(price * (1 - pct / 100)));
  const fields = printTemplate?.fields ?? DEFAULT_LABEL_FIELDS;
  const items = rows.map((r) => ({ name: `${offer && promotionApplied ? `${offerName}: ` : ''}${r.p.name}`.slice(0, 60), unit: unitLine(r) || undefined, price: `KES ${((offer && promotionApplied ? offerPrice(r.priceCents) : r.priceCents) / 100).toFixed(2)}`, barcode: r.code ?? '', copies: r.copies, batchNo: r.batchNo, expiry: r.expiry }));
  const unsupportedBarcodes = fields.barcode ? rows.filter((r) => !/^[\x20-\x7e]+$/.test(r.code ?? '')) : [];
  const tooWideBarcodes = fields.barcode ? rows.filter((r) => {
    if (!r.code || !/^[\x20-\x7e]+$/.test(r.code)) return false;
    const maxWidthMm = printTemplate ? printTemplate.widthMm - 4 : output === 'shelf' ? paperWidth - 8 : size === 'compact' ? 28.7 : 46;
    const svg = labelBarcodeSvg(r.code, { heightMm: size === 'half' ? 5 : 9, maxWidthMm });
    return Number(/width="([0-9.]+)mm"/.exec(svg)?.[1] ?? 0) > maxWidthMm;
  }) : [];
  useEffect(() => {
    if (!canManageProducts || !tooWideBarcodes.length) return;
    const pending = tooWideBarcodes.filter((r) => !shortCodeAttempts.current.has(r.key));
    if (!pending.length) return;
    pending.forEach((r) => shortCodeAttempts.current.add(r.key));
    setCreatingShortCodes(true);
    setShortCodeError(false);
    void Promise.all(pending.map(async (r) => {
      const result = await api<{ data: { code: string } }>(`/products/${r.p._id}/print-barcode-alias`, { body: { unitCode: r.unitCode, sourceCode: r.code } });
      onBarcodeAlias(r.key, result.data.code);
    })).catch(() => setShortCodeError(true)).finally(() => setCreatingShortCodes(false));
  }, [tooWideBarcodes, canManageProducts, onBarcodeAlias]);
  const applyOfferNow = async () => {
    const ends = new Date(offerEndsAt);
    if (!canApplyOffer) { toast.error('Applying an offer needs prices.manage and the Promotions module'); return; }
    if (!offerName.trim() || pct <= 0 || !Number.isFinite(ends.getTime()) || ends <= new Date()) { toast.error('Enter an offer name, a discount from 1% to 90%, and a future end date'); return; }
    setApplyingOffer(true);
    try {
      await api('/promotions', { body: {
        name: offerName.trim(), kind: 'percent', value: Math.round(pct * 100),
        productIds: [...new Set(rows.map((r) => r.p._id))], categoryIds: [], branchIds: [], minQty: 0,
        startsAt: new Date().toISOString(), endsAt: ends.toISOString(), active: true,
      } });
      setPromotionApplied(true);
      toast.success(`Offer applied to ${new Set(rows.map((r) => r.p._id)).size} products in POS`);
    } catch (e) { toast.error(e); }
    finally { setApplyingOffer(false); }
  };
  const print = async () => {
    if (!choice) return;
    if (total > 10000) { toast.error('A print batch can contain at most 10,000 labels.'); return; }
    if (templateBrowserOnly && choice.via !== 'browser') { toast.error('This template needs the print window so its full layout and size are preserved'); return; }
    if ((output === 'shelf' || output === 'sheet') && choice.via !== 'browser') { toast.error('Choose “Print window on this computer” to print shelf price tags'); return; }
    if (offer && !promotionApplied) { toast.error('Apply the offer to POS before printing offer prices'); return; }
    if (unsupportedBarcodes.length) { toast.error('Some barcodes contain characters this label format cannot print. Edit them to use standard printable characters, then retry.'); return; }
    if (tooWideBarcodes.length) { toast.error(`${tooWideBarcodes.length} barcode${tooWideBarcodes.length === 1 ? '' : 's'} cannot fit at a scan-safe width on this label. Use an EAN/UPC code, a larger tag, or a shorter code.`); return; }
    try { localStorage.setItem('afey.labelPrinter', JSON.stringify({ id: choice.id, language, size })); } catch { /* ignore */ }
    if (direct && items.some((i) => !/^[A-Za-z0-9-]{1,40}$/.test(i.barcode))) { toast.error('A barcode has characters label printers cannot print: use the print window'); return; }
    setState({ state: 'printing' });
    try {
      if (choice.via === 'browser') {
        await printHtmlString(printTemplate ? templateLabelsHtml(rows, printTemplate, false, offer && promotionApplied ? pct : 0) : labelsHtml(rows, { size, output, design, color, paperWidth, offerPercent: offer && promotionApplied ? pct : 0, offerName }));
        await api('/hardware/labels/jobs', { body: { name: printTemplate?.name ?? 'Label batch', templateName: printTemplate?.name, category: printTemplate?.category ?? 'sticky', status: 'dialog_opened', printer: choice.label, language: 'browser', labelCount: total, items } }).catch(() => undefined);
        setState({ state: 'browser' });
        return;
      }
      if (choice.via === 'bridge' || choice.via === 'bridge-system') {
        const payload = (await api<{ data: { payload: string } }>('/hardware/labels', { body: { language, size, items } })).data.payload;
        const base64 = btoa(unescape(encodeURIComponent(payload)));
        await bridge('/print/raw', choice.via === 'bridge' ? { printer: choice.name, base64 } : { systemPrinter: choice.name, base64 }, 20_000);
        await api('/hardware/labels/jobs', { body: { name: printTemplate?.name ?? 'Label batch', templateName: printTemplate?.name, category: printTemplate?.category ?? 'sticky', status: 'sent', printer: choice.label, language, labelCount: total, items } }).catch(() => undefined);
      } else {
        await api('/hardware/labels/print', { body: { language, size, items, name: printTemplate?.name ?? 'Label batch', templateName: printTemplate?.name, category: printTemplate?.category ?? 'sticky', ...(choice.via === 'server' ? { localPrinter: choice.name } : { deviceId: choice.name }) } });
      }
      setState({ state: 'done', message: `${total} labels sent to ${choice.label}` });
      toast.success(`${total} labels sent to ${choice.label}`);
    } catch (e: any) {
      await api('/hardware/labels/jobs', { body: { name: printTemplate?.name ?? 'Label batch', templateName: printTemplate?.name, category: printTemplate?.category ?? 'sticky', status: 'failed', printer: choice.label, language: choice.via === 'browser' ? 'browser' : language, labelCount: total, items, error: e?.message ?? 'The printer was not reached' } }).catch(() => undefined);
      setState({ state: 'failed', message: e?.message ?? 'The printer was not reached' });
    }
  };
  const sizeLabel = template ? `${template.widthMm} × ${template.heightMm} mm` : output === 'sheet' ? '60 × 40 mm tags on A4' : size === 'half' ? '50 × 15 mm' : size === 'compact' ? '30 × 20 mm' : '50 × 30 mm';
  const printDescription = output === 'shelf' ? `${paperWidth} mm roll shelf tags` : output === 'sheet' ? 'A4 shelf price tags' : `${sizeLabel} labels`;
  return (
    <Modal open onClose={onClose} title="Print labels" subtitle={`${total} ${output === 'shelf' || output === 'sheet' ? 'shelf tag' : 'label'}${total === 1 ? '' : 's'} · ${printDescription}`} icon="printer" size="lg"
      footer={<><Button variant="secondary" onClick={onClose}>Close</Button><Button loading={state?.state === 'printing' || creatingShortCodes} disabled={total > 10000 || !choice || unsupportedBarcodes.length > 0 || tooWideBarcodes.length > 0 || creatingShortCodes || (offer && !promotionApplied) || ((output === 'shelf' || output === 'sheet') && choice.via !== 'browser') || (templateBrowserOnly && choice.via !== 'browser')} onClick={print}><Icon name="printer" className="h-4 w-4" />{creatingShortCodes ? 'Making short barcodes…' : `Print ${total} labels`}</Button></>}>
      <div className="space-y-4" data-testid="print-labels-panel">
        <div className="grid gap-3 sm:grid-cols-2">
          {template ? <Field label="Label type"><Input readOnly value={template.mediaType === 'sheet' ? 'A4 shelf price tags' : template.mediaType === 'thermal_roll' ? 'Shelf tag on thermal roll' : template.category === 'promo' ? 'Promotional tag' : template.category === 'wholesale' ? 'Wholesale tag' : 'Barcode sticker'} /></Field>
            : <Field label="Label type"><Select value={output} onChange={(e) => setOutput(e.target.value as LabelOutput)} options={[{ value: 'sticker', label: 'Barcode sticker' }, { value: 'shelf', label: 'Shelf price tag (thermal roll)' }, { value: 'sheet', label: 'Shelf price tag (A4 sheet)' }]} /></Field>}
          {output === 'shelf' ? <Field label="Thermal roll width"><Select value={String(paperWidth)} onChange={(e) => setPaperWidth(Number(e.target.value) as 58 | 80)} options={[{ value: '58', label: '58 mm roll' }, { value: '80', label: '80 mm roll' }]} /></Field>
            : output === 'sheet' ? <Field label="A4 tag size"><Input readOnly value={`${printTemplate?.widthMm ?? 60} × ${printTemplate?.heightMm ?? 40} mm`} /></Field>
              : <Field label="Sticker size"><Select value={size} onChange={(e) => setSize(e.target.value as LabelSize)} options={[{ value: 'standard', label: 'Standard · 50 × 30 mm' }, { value: 'half', label: 'Half height · 50 × 15 mm' }, { value: 'compact', label: 'Compact · 30 × 20 mm' }]} /></Field>}
          {!template && <Field label="Design"><Select value={design} onChange={(e) => setDesign(e.target.value as LabelDesign)} options={[{ value: 'supermarket', label: 'Supermarket price tag' }, { value: 'medicine', label: 'Medicine / clean' }, { value: 'clean', label: 'Minimal clean' }]} /></Field>}
          {!template && <Field label="Accent colour"><Select value={color} onChange={(e) => setColor(e.target.value as LabelColor)} options={[{ value: 'red', label: 'Red' }, { value: 'blue', label: 'Blue' }, { value: 'green', label: 'Green' }, { value: 'black', label: 'Black' }]} /></Field>}
        </div>
        {output === 'shelf' && <p className="text-xs text-ink-500">Prints one shelf tag per product on ordinary receipt-roll thermal printers. Choose the matching roll in the print dialog.</p>}
        {output === 'sheet' && <p className="text-xs text-ink-500">Prints multiple shelf price tags per A4 page. Pick a saved sheet template in the template library to change tag size, design, or positions.</p>}
        {output === 'sheet' && choice?.via === 'browser' && <p className="text-xs text-ink-500">In the print dialog, use A4 paper and print at 100% scale so the tag dimensions stay accurate.</p>}
        {(output === 'shelf' || output === 'sheet') && choice?.via !== 'browser' && <p className="text-xs text-amber-700">Choose “Print window on this computer” above for shelf price tags.</p>}
        <Field label="Printer">
          <select className="input" value={choice?.id ?? ''} onChange={(e) => { setChoiceId(e.target.value); const c = list.find((x) => x.id === e.target.value); if (c?.language) setLanguage(c.language); }} aria-label="Printer">
            {groups.map((g) => <optgroup key={g} label={g}>{list.filter((c) => c.group === g).map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}</optgroup>)}
          </select>
        </Field>
        {choices.isLoading && <p className="text-xs text-ink-500">Looking for printers…</p>}
        {templateBrowserOnly && choice?.via !== 'browser' && <p className="rounded bg-amber-50 p-2 text-xs text-amber-800">Saved templates use the browser print window so the printed layout matches its preview. Choose A4 paper for shelf tag sheets or the matching label stock for a label template.</p>}
        {choice?.via === 'browser' && output === 'sticker' && <p className="text-xs text-ink-500">Opens the print window: use {sizeLabel} labels and print at 100% scale.</p>}
        {offer && <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 dark:bg-amber-950/20">
          <Checkbox label="Mark as offer and apply to POS now" checked={offer} onChange={(v) => { if (!promotionApplied) setOffer(v); }} />
          <div className="mt-3 grid gap-3 sm:grid-cols-3">
            <Field label="Offer name"><Input disabled={promotionApplied} value={offerName} onChange={(e) => setOfferName(e.target.value)} /></Field>
            <Field label="Discount %"><Input disabled={promotionApplied} type="number" min={1} max={90} step="0.5" value={offerPercent} onChange={(e) => setOfferPercent(e.target.value)} /></Field>
            <Field label="Offer ends"><Input disabled={promotionApplied} type="datetime-local" value={offerEndsAt} onChange={(e) => setOfferEndsAt(e.target.value)} /></Field>
          </div>
          {!promotionApplied ? <Button className="mt-2" size="sm" disabled={!canApplyOffer || applyingOffer} loading={applyingOffer} onClick={applyOfferNow}>Apply offer to POS</Button>
            : <p className="mt-2 text-xs font-semibold text-emerald-700">Offer is active in POS. These labels show the discounted price.</p>}
          {!canApplyOffer && !promotionApplied && <p className="mt-2 text-xs text-amber-800">Applying offers needs the Promotions module and prices.manage permission.</p>}
        </div>}
        {!offer && <Checkbox label="Mark as offer and apply it in POS" checked={false} onChange={(v) => { if (v) setOffer(true); }} />}
        {direct && (
          <Field label="Printer language" hint="ZPL for Zebra, TSPL for TSC, Xprinter and most other thermal label printers">
            <Select value={language} onChange={(e) => setLanguage(e.target.value as 'zpl' | 'tspl')} options={[{ value: 'zpl', label: 'ZPL (Zebra)' }, { value: 'tspl', label: 'TSPL (TSC, Xprinter…)' }]} />
          </Field>
        )}
        {!bridgeConfigured() && <p className="text-xs text-ink-500">To print straight to a USB label printer on this PC without the print window, pair the Afey device bridge (Hardware → This computer).</p>}
        {state && <PrintingVisual state={state.state} message={state.message} />}
        <div>
          <div className="label">Preview (one of each)</div>
          <iframe title="Label preview" srcDoc={printTemplate ? templateLabelsHtml(rows, printTemplate, true, offer && promotionApplied ? pct : 0) : labelsHtml(rows, { preview: true, size, output, design, color, paperWidth, offerPercent: offer ? pct : 0, offerName })} sandbox="" className={`w-full rounded-md border border-ink-100 dark:border-ink-800 ${output === 'sheet' ? 'h-[560px]' : 'h-64'}`} />
          {unsupportedBarcodes.length > 0 && <p className="mt-2 text-xs text-red-700">{unsupportedBarcodes.length} barcode{unsupportedBarcodes.length === 1 ? '' : 's'} contain unsupported characters and cannot be printed.</p>}
          {tooWideBarcodes.length > 0 && creatingShortCodes && <p className="mt-2 text-xs text-blue-700">Creating linked short barcodes. The original product barcodes will remain unchanged.</p>}
          {tooWideBarcodes.length > 0 && !creatingShortCodes && !canManageProducts && <p className="mt-2 text-xs text-red-700">{tooWideBarcodes.length} barcode{tooWideBarcodes.length === 1 ? '' : 's'} need shorter print codes. Product management permission is needed to create linked codes.</p>}
          {tooWideBarcodes.length > 0 && !creatingShortCodes && canManageProducts && shortCodeError && <p className="mt-2 text-xs text-red-700">A linked short barcode could not be created. Close and reopen this print panel to retry.</p>}
          {tooWideBarcodes.length > 0 && !creatingShortCodes && canManageProducts && !shortCodeError && <p className="mt-2 text-xs text-red-700">{tooWideBarcodes.length} barcode{tooWideBarcodes.length === 1 ? '' : 's'} still cannot fit at the minimum scan-safe bar width. Choose a larger tag or a shorter code.</p>}
        </div>
      </div>
    </Modal>
  );
}

type LabelRow = { key: string; p: any; unitCode: string; unitName: string; factor: number; code: string | null; priceCents: number; copies: number; on: boolean; batchNo?: string; expiry?: string };

/** One label line per unit the product is sold in: its own barcode and its own price (unit price, else base x factor). */
function labelRows(p: any): LabelRow[] {
  const base = { code: p.baseUnit, name: p.baseUnit === 'pc' ? 'Piece' : p.baseUnit, factor: 1, prices: {} as Record<string, number | undefined> };
  const units = [base, ...(p.units ?? []).filter((u: any) => u.code !== p.baseUnit)];
  return units.map((u: any) => {
    const own = p.barcodes?.find((b: any) => b.unitCode === u.code)?.code ?? null;
    return {
      key: `${p._id}:${u.code}`, p, unitCode: u.code, unitName: u.name || u.code, factor: u.factor,
      // The base unit can always fall back to the SKU (the till finds it); other units need their own barcode.
      code: own ?? (u.code === p.baseUnit ? p.sku : null),
      priceCents: u.prices?.retail ?? Math.round((p.prices?.retail ?? 0) * u.factor),
      copies: 1, on: true,
    };
  });
}

function parseLabelCsv(source: string): string[][] {
  source = source.replace(/^\uFEFF/, '');
  if (source.length > 1_000_000) throw new Error('The CSV is too large (maximum 1 MB).');
  const rows: string[][] = [];
  let row: string[] = [], field = '', quoted = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (quoted) {
      if (ch === '"' && source[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && source[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (quoted) throw new Error('The CSV contains an unfinished quoted field.');
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((cell) => cell.trim()));
}

function LabelBatchQueue({ template }: { template?: SavedLabelTemplate }) {
  const toast = useToast();
  const { can, has } = useAuth();
  const [rows, setRows] = useState<LabelRow[]>([]);
  const [workingTemplate, setWorkingTemplate] = useState(template);
  const [error, setError] = useState<unknown>(null);
  const [queueSearch, setQueueSearch] = useState('');
  const [importPo, setImportPo] = useState(false);
  const [importing, setImporting] = useState(false);
  const [categoryId, setCategoryId] = useState('');
  const csvInput = useRef<HTMLInputElement>(null);
  const [layout, setLayout] = useState<LabelSize>(() => {
    try { const saved = JSON.parse(localStorage.getItem('afey.labelPrinter') ?? '{}'); return saved.size === 'half' || saved.size === 'compact' ? saved.size : 'standard'; } catch { return 'standard'; }
  });
  const purchaseOrders = useQuery({ queryKey: ['label-purchase-orders'], queryFn: () => api<{ data: any[] }>('/purchase-orders', { query: { limit: 100 } }).then((r) => r.data), enabled: importPo });
  const categories = useQuery({ queryKey: ['label-categories'], queryFn: () => api<{ data: any[] }>('/categories').then((r) => r.data) });
  const upd = (key: string, patch: Partial<LabelRow>) => setRows((all) => all.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const add = (p: any) => setRows((all) => {
    const byKey = new Map(all.map((r) => [r.key, r]));
    for (const row of labelRows(p)) byKey.set(row.key, { ...row, ...(byKey.get(row.key) ?? {}) });
    return [...byKey.values()];
  });
  const makeBarcode = async (r: LabelRow) => {
    try {
      const res = await api<{ data: { code: string } }>(`/products/${r.p._id}/unit-barcode`, { body: { unitCode: r.unitCode } });
      upd(r.key, { code: res.data.code });
      toast.success(`In-store barcode ${res.data.code} added to ${r.p.name} (${r.unitName})`);
    } catch (e) { setError(e); }
  };
  const printable = rows.filter((r) => r.on && r.code && r.copies > 0);
  const [panel, setPanel] = useState(false);
  const totalLabels = printable.reduce((sum, r) => sum + r.copies, 0);
  const mergeImported = (incoming: LabelRow[]) => {
    const byKey = new Map(rows.map((r) => [r.key, r]));
    for (const row of incoming) byKey.set(row.key, { ...row, ...(byKey.get(row.key) ?? {}), copies: row.copies, on: true });
    const next = [...byKey.values()];
    if (next.filter((r) => r.on && r.code && r.copies > 0).reduce((sum, r) => sum + r.copies, 0) > 10000) throw new Error('The complete print queue cannot exceed 10,000 labels.');
    setRows(next);
  };
  const importCsv = async (file?: File) => {
    if (!file) return;
    setImporting(true); setError(null);
    try {
      const [header, ...data] = parseLabelCsv(await file.text());
      if (!header) throw new Error('The CSV has no header row.');
      if (data.length > 500) throw new Error('A label import can contain at most 500 product rows.');
      const heads = header.map((h) => h.trim().toLowerCase().replace(/[ _-]+/g, ''));
      const codeAt = heads.findIndex((h) => ['barcode', 'sku', 'code', 'plu'].includes(h));
      const nameAt = heads.findIndex((h) => ['product', 'name', 'productname'].includes(h));
      const qtyAt = heads.findIndex((h) => ['copies', 'quantity', 'qty', 'labels'].includes(h));
      const unitAt = heads.findIndex((h) => ['unit', 'unitcode'].includes(h));
      if (codeAt < 0 && nameAt < 0) throw new Error('Include a Barcode, SKU or Product column.');
      const imported: LabelRow[] = [], failures: string[] = [];
      for (let i = 0; i < data.length; i += 8) {
        await Promise.all(data.slice(i, i + 8).map(async (cells, offset) => {
          const line = i + offset + 2;
          const code = codeAt >= 0 ? cells[codeAt]?.trim() : '';
          const name = nameAt >= 0 ? cells[nameAt]?.trim() : '';
          const copies = Number(qtyAt >= 0 ? cells[qtyAt] : '1');
          if (!Number.isSafeInteger(copies) || copies < 1 || copies > 10000) { failures.push(`Line ${line}: copies must be a whole number from 1 to 10,000.`); return; }
          let product: any, unitCode: string | undefined;
          if (code) {
            try { const result = await api<{ data: { product: any; unitCode: string } }>('/products/lookup', { query: { code } }); product = result.data.product; unitCode = result.data.unitCode; } catch { /* try exact name below */ }
          }
          if (!product && name) {
            try {
              const result = await api<{ data: any[] }>('/products', { query: { q: name, active: 'true', limit: 8 } });
              product = result.data.find((p) => p.name.trim().toLowerCase() === name.toLowerCase());
            } catch { /* add a row-level error below */ }
          }
          if (!product) { failures.push(`Line ${line}: no exact product match for ${code || name || 'empty code'}.`); return; }
          const requestedUnit = unitAt >= 0 ? cells[unitAt]?.trim() : '';
          const unit = requestedUnit || unitCode || product.baseUnit;
          const row = labelRows(product).find((r) => r.unitCode.toLowerCase() === unit.toLowerCase());
          if (!row) { failures.push(`Line ${line}: ${product.name} does not have a ${unit} label unit.`); return; }
          if (row) imported.push({ ...row, copies });
        }));
      }
      const combined = new Map<string, LabelRow>();
      for (const row of imported) {
        const previous = combined.get(row.key);
        combined.set(row.key, { ...row, copies: (previous?.copies ?? 0) + row.copies });
      }
      const batch = [...combined.values()];
      if (!batch.length) throw new Error(failures.slice(0, 8).join('\n') || 'No products could be imported.');
      if (batch.reduce((sum, r) => sum + r.copies, 0) > 10000) throw new Error('The imported batch exceeds the 10,000-label safety limit.');
      mergeImported(batch);
      setError(failures.length ? failures.slice(0, 8).join('\n') : null);
      toast.success(`${batch.length} product units added. ${failures.length ? `${failures.length} row(s) skipped; see details.` : ''}`);
    } catch (e) { setError(e); }
    finally { setImporting(false); if (csvInput.current) csvInput.current.value = ''; }
  };
  const importPurchaseOrder = async (id: string) => {
    setImporting(true); setError(null);
    try {
      const po = await api<{ data: any }>(`/purchase-orders/${id}`).then((r) => r.data);
      const outstanding = (po.lines ?? []).filter((l: any) => Number(l.qty) > Number(l.receivedQty ?? 0));
      const productIds = [...new Set(outstanding.map((l: any) => String(l.productId)))];
      const products = await Promise.all(productIds.map((productId) => api<{ data: any }>(`/products/${productId}`).then((r) => r.data)));
      const byId = new Map(products.map((p: any) => [String(p._id), p]));
      const batch = outstanding.map((line: any) => {
        const product = byId.get(String(line.productId));
        if (!product) return null;
        const row = labelRows(product).find((r) => r.unitCode === line.unitCode);
        const copies = Math.ceil(Number(line.qty) - Number(line.receivedQty ?? 0));
        return row && copies > 0 ? { ...row, copies } : null;
      }).filter(Boolean) as LabelRow[];
      if (!batch.length) throw new Error('This purchase order has no outstanding quantities to label.');
      if (batch.reduce((sum, r) => sum + r.copies, 0) > 10000) throw new Error('The purchase order exceeds the 10,000-label safety limit.');
      mergeImported(batch); setImportPo(false);
      toast.success(`Added ${batch.length} product lines from ${po.number}.`);
    } catch (e) { setError(e); }
    finally { setImporting(false); }
  };
  useEffect(() => {
    try {
      const raw = localStorage.getItem('afey.labelReprint');
      if (!raw) return;
      const batch = JSON.parse(raw) as { items?: { name: string; unit?: string; price: string; barcode: string; copies: number; batchNo?: string; expiry?: string }[] };
      if (Array.isArray(batch.items) && batch.items.length) {
        setRows(batch.items.map((i, index) => {
          const price = Number(i.price.replace(/[^0-9.]/g, ''));
          const p = { _id: `reprint-${index}`, name: i.name, sku: i.barcode, baseUnit: i.unit || 'pc', attributes: {} };
          return { key: `reprint-${index}`, p, unitCode: p.baseUnit, unitName: i.unit || 'Piece', factor: 1, code: i.barcode || null, priceCents: Number.isFinite(price) ? Math.round(price * 100) : 0, copies: i.copies, on: true, batchNo: i.batchNo, expiry: i.expiry };
        }));
        setPanel(true);
      }
      localStorage.removeItem('afey.labelReprint');
    } catch { /* ignore malformed saved batch */ }
  }, []);
  const products = [...new Map(rows.map((r) => [r.p._id, r.p])).values()];
  const queuedProducts = products.filter((p) => (!categoryId || String(p.categoryId ?? '') === categoryId) && `${p.name} ${p.sku}`.toLowerCase().includes(queueSearch.toLowerCase()));
  const pagePreviewRows = workingTemplate?.mediaType === 'sheet' && printable.length
    ? Array.from({ length: sheetPositionsOf(workingTemplate).length }, (_, i) => ({ ...(printable[i] ?? printable[0]!), key: `sheet-preview-${i}`, copies: 1 }))
    : printable.slice(0, 1);
  return (
    <div className="max-w-[1400px]">
      <input ref={csvInput} type="file" accept=".csv,text/csv" className="sr-only" aria-label="Import labels from CSV" onChange={(e) => void importCsv(e.target.files?.[0])} />
      <PageHeader title="Batch print queue" subtitle="Search products, import quantities and print a reviewed batch."
        actions={<><Button variant="secondary" disabled={importing} onClick={() => csvInput.current?.click()}>Import CSV</Button>{can('purchasing.read') && <Button variant="secondary" disabled={importing} onClick={() => setImportPo(true)}>Import PO</Button>}<Button onClick={() => setPanel(true)} disabled={!printable.length || totalLabels > 10000 || importing}><Icon name="printer" className="h-4 w-4" />Print {totalLabels || ''} labels</Button></>} />
      {workingTemplate && <div className="mb-3 flex items-center justify-between rounded border border-blue-200 bg-blue-50 p-2 text-sm text-blue-900"><span>Using <strong>{workingTemplate.name}</strong> · {workingTemplate.widthMm} × {workingTemplate.heightMm} mm</span><Button size="sm" variant="ghost" onClick={() => { setWorkingTemplate(undefined); try { localStorage.removeItem('afey.labelTemplate'); } catch { /* storage unavailable */ } }}>Clear template</Button></div>}
      {panel && <PrintLabelsPanel rows={printable} onClose={() => setPanel(false)} canApplyOffer={can('prices.manage') && has('promotions')} canManageProducts={can('products.manage')} onBarcodeAlias={(key, code) => setRows((all) => all.map((r) => r.key === key ? { ...r, code } : r))} template={workingTemplate} initialSize={layout} />}
      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1.8fr)_minmax(300px,1fr)]">
      <Card>
        <div className="mb-3 grid gap-2 md:grid-cols-[minmax(220px,1fr)_180px_minmax(170px,220px)]"><ProductPicker onPick={add} categoryId={categoryId} placeholder="Scan barcode or search SKU / product..." /><Select aria-label="Filter category" value={categoryId} onChange={(e) => setCategoryId(e.target.value)} options={(categories.data ?? []).map((c: any) => ({ value: c._id, label: c.name }))} placeholder="All categories" /><Input value={queueSearch} onChange={(e) => setQueueSearch(e.target.value)} placeholder="Filter queued products" aria-label="Filter queued products" /></div>
        <div className="mt-3 space-y-3" data-testid="label-rows">
          {queuedProducts.map((p) => (
            <div key={p._id} className="rounded-lg border border-ink-100 dark:border-ink-800">
              <div className="flex items-center justify-between border-b border-ink-100 px-3 py-2 dark:border-ink-800">
                <span className="font-medium">{p.name}</span>
                <Button size="sm" variant="ghost" aria-label={`Remove ${p.name}`} onClick={() => setRows((all) => all.filter((r) => r.p._id !== p._id))}><Icon name="x" className="h-4 w-4" /></Button>
              </div>
              <ul className="divide-y divide-ink-100 dark:divide-ink-800">
                {rows.filter((r) => r.p._id === p._id).map((r) => (
                  <li key={r.key} className="flex flex-wrap items-center gap-3 px-3 py-2 text-sm">
                    <Checkbox label={r.factor === 1 ? `${r.unitName}` : `${r.unitName} (${r.factor} ${p.baseUnit})`} checked={r.on} onChange={(v) => upd(r.key, { on: v })} />
                    <span className="font-semibold tabular-nums">{money(r.priceCents)}</span>
                    {r.code ? <span className="font-mono text-xs text-ink-500">{r.code}</span>
                      : <span className="flex items-center gap-2 text-xs text-amber-700">No barcode for this unit{can('products.manage') && <Button size="sm" variant="secondary" onClick={() => makeBarcode(r)}>Make in-store barcode</Button>}</span>}
                    {workingTemplate?.fields.batchExpiry && <div className="flex gap-2"><Input className="w-28" maxLength={40} placeholder="Batch no." value={r.batchNo ?? ''} onChange={(e) => upd(r.key, { batchNo: e.target.value })} aria-label={`Batch number for ${p.name}`} /><Input className="w-36" type="date" value={r.expiry ?? ''} onChange={(e) => upd(r.key, { expiry: e.target.value })} aria-label={`Expiry date for ${p.name}`} /></div>}
                    <span className="flex-1" />
                    <Input className="w-20" type="number" min={0} max={10000} step={1} value={r.copies} onChange={(e) => upd(r.key, { copies: Math.max(0, Math.min(10000, Math.floor(Number(e.target.value) || 0))) })} aria-label={`Copies of ${p.name} ${r.unitName}`} />
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        <ErrorBox error={error} />
      </Card>
      <Card title="Print job summary">
        <div className="mb-3 flex items-center justify-between text-sm"><span>{new Set(printable.map((r) => r.p._id)).size} products</span><strong>{totalLabels} labels</strong></div>
        {workingTemplate?.mediaType === 'sheet' ? <div className="rounded border border-ink-100 p-2 text-xs text-ink-600 dark:border-ink-800">A4 {workingTemplate.sheetOrientation} page · {sheetPositionsOf(workingTemplate).length} tag positions</div>
          : <Field label="Sheet / roll layout"><Select value={layout} onChange={(e) => { const size = e.target.value as LabelSize; setLayout(size); try { const saved = JSON.parse(localStorage.getItem('afey.labelPrinter') ?? '{}'); localStorage.setItem('afey.labelPrinter', JSON.stringify({ ...saved, size })); } catch { /* storage unavailable */ } }} options={[{ value: 'standard', label: '50 × 30 mm label' }, { value: 'half', label: '50 × 15 mm compact roll' }, { value: 'compact', label: '30 × 20 mm compact label' }]} /></Field>}
        <div className="mt-3 rounded border border-ink-100 p-2 dark:border-ink-800"><div className="mb-2 text-[10px] font-semibold uppercase text-ink-500">Live preview</div>{printable.length ? <iframe title="Queued label preview" srcDoc={workingTemplate ? templateLabelsHtml(pagePreviewRows, workingTemplate, true) : labelsHtml(pagePreviewRows, { preview: true, size: layout })} sandbox="" className={`w-full rounded bg-ink-50 ${workingTemplate?.mediaType === 'sheet' ? workingTemplate.sheetOrientation === 'landscape' ? 'h-[300px]' : 'h-[560px]' : 'h-48'}`} /> : <div className="grid h-48 place-items-center text-sm text-ink-500">Add a product to preview labels.</div>}</div>
        <div className="mt-3 rounded bg-ink-50 p-3 text-sm dark:bg-ink-900"><div className="text-xs text-ink-500">Target printer</div><div className="mt-1 font-medium">Select printer in print settings</div></div>
      <Button className="mt-3 w-full" disabled={!printable.length || totalLabels > 10000 || importing} onClick={() => setPanel(true)}><Icon name="printer" className="h-4 w-4" />Send {totalLabels} labels to printer</Button>
      {totalLabels > 10000 && <p className="mt-2 text-xs text-red-700">A print batch is limited to 10,000 labels.</p>}
      </Card>
      </div>
      {importPo && <Modal open onClose={() => setImportPo(false)} title="Import purchase order" subtitle="Outstanding quantities become label copies." size="lg">
        {purchaseOrders.isLoading ? <Loading /> : purchaseOrders.isError ? <ErrorBox error={purchaseOrders.error} /> : <div className="max-h-[60vh] space-y-2 overflow-y-auto">
          {(purchaseOrders.data ?? []).filter((po: any) => ['draft', 'sent', 'partially_received'].includes(po.status)).map((po: any) => <button type="button" key={po._id} disabled={importing} onClick={() => void importPurchaseOrder(po._id)} className="flex w-full items-center justify-between rounded border border-ink-100 p-3 text-left hover:border-brand-300 hover:bg-brand-50 disabled:opacity-50 dark:border-ink-800 dark:hover:bg-ink-800"><span><strong>{po.number}</strong><small className="ml-2 text-ink-500">{po.supplierId?.name ?? 'Supplier'} · {dateTime(po.createdAt)}</small></span><span className="text-xs text-ink-500">{po.lines?.length ?? 0} lines · {po.status}</span></button>)}
          {!(purchaseOrders.data ?? []).some((po: any) => ['draft', 'sent', 'partially_received'].includes(po.status)) && <p className="p-6 text-center text-sm text-ink-500">No open purchase orders found.</p>}
        </div>}{importing && <div className="mt-3"><Loading /></div>}<ErrorBox error={error} />
      </Modal>}
    </div>
  );
}

const LABEL_PRESETS: SavedLabelTemplate[] = [
  { name: 'Standard Retail Sticky Barcode', category: 'sticky', widthMm: 50, heightMm: 30, mediaType: 'thermal_gap', design: 'supermarket', color: 'red', fields: { ...DEFAULT_LABEL_FIELDS }, headline: 'SPECIAL OFFER · SAVE 20%', sheetOrientation: 'portrait' },
  { name: 'Supermarket Weekend Promo', category: 'promo', widthMm: 100, heightMm: 70, mediaType: 'cardstock', design: 'supermarket', color: 'red', fields: { ...DEFAULT_LABEL_FIELDS, wasPrice: true }, headline: 'WEEKEND SPECIAL · SAVE 20%', sheetOrientation: 'portrait' },
  { name: 'Wholesale Carton & Pallet Tag', category: 'wholesale', widthMm: 100, heightMm: 150, mediaType: 'cardstock', design: 'clean', color: 'black', fields: { ...DEFAULT_LABEL_FIELDS, caseQty: true, batchExpiry: true }, headline: 'WHOLESALE', sheetOrientation: 'portrait' },
  { name: 'Fresh Produce & Scale Sticker', category: 'sticky', widthMm: 50, heightMm: 40, mediaType: 'thermal_gap', design: 'medicine', color: 'green', fields: { ...DEFAULT_LABEL_FIELDS }, headline: 'FRESH PRODUCE', sheetOrientation: 'portrait' },
  { name: 'Multi-Buy & Clearance Tag', category: 'promo', widthMm: 70, heightMm: 50, mediaType: 'cardstock', design: 'supermarket', color: 'yellow', fields: { ...DEFAULT_LABEL_FIELDS, wasPrice: true }, headline: 'CLEARANCE · BUY 2 GET 1', sheetOrientation: 'portrait' },
  { name: 'Bulk Volume Tier Shelf Sign', category: 'wholesale', widthMm: 100, heightMm: 70, mediaType: 'cardstock', design: 'clean', color: 'blue', fields: { ...DEFAULT_LABEL_FIELDS, caseQty: true }, headline: 'BULK PRICING', sheetOrientation: 'portrait' },
  { name: 'A4 Shelf Price Tags · 60 × 40 mm', category: 'sticky', widthMm: 60, heightMm: 40, mediaType: 'sheet', design: 'supermarket', color: 'blue', fields: { ...DEFAULT_LABEL_FIELDS, description: true }, headline: 'SHELF PRICE', sheetOrientation: 'portrait' },
  { name: 'A4 Promo Shelf Tags · 60 × 40 mm', category: 'promo', widthMm: 60, heightMm: 40, mediaType: 'sheet', design: 'supermarket', color: 'red', fields: { ...DEFAULT_LABEL_FIELDS, description: true, wasPrice: true }, headline: 'WEEKLY SPECIAL', sheetOrientation: 'portrait' },
  { name: 'A4 Large Shelf Cards · 90 × 60 mm', category: 'sticky', widthMm: 90, heightMm: 60, mediaType: 'sheet', design: 'clean', color: 'black', fields: { ...DEFAULT_LABEL_FIELDS, description: true }, headline: 'PRICE' , sheetOrientation: 'portrait' },
  { name: 'A4 Landscape Price Tags · 60 × 40 mm', category: 'sticky', widthMm: 60, heightMm: 40, mediaType: 'sheet', design: 'medicine', color: 'green', fields: { ...DEFAULT_LABEL_FIELDS, description: true }, headline: 'FRESH PRICE', sheetOrientation: 'landscape' },
];

const LABEL_VIEWS = [
  { mode: 'hub', path: '/labels', label: 'Label printing hub' },
  { mode: 'designer', path: '/labels/designer', label: 'Label designer' },
  { mode: 'batch', path: '/labels/batch', label: 'Batch print queue' },
  { mode: 'jobs', path: '/labels/jobs', label: 'Print history' },
  { mode: 'templates', path: '/labels/templates', label: 'Template library' },
] as const;

function LabelViewNav({ mode }: { mode: string }) {
  return <nav className="mb-4 flex flex-wrap gap-2 border-b border-ink-200 pb-2 dark:border-ink-800" aria-label="Label printing">
    {LABEL_VIEWS.map((v) => <Link key={v.mode} to={v.path} className={`rounded px-3 py-2 text-sm ${mode === v.mode ? 'bg-brand-600 font-semibold text-white' : 'text-ink-600 hover:bg-ink-100 dark:text-ink-300 dark:hover:bg-ink-800'}`}>{v.label}</Link>)}
  </nav>;
}

function LabelHub() {
  const overview = useQuery({ queryKey: ['labels-overview'], queryFn: () => api<{ data: any }>('/hardware/labels/overview').then((r) => r.data), refetchInterval: 30_000 });
  const printers = useQuery({ queryKey: ['label-printers'], queryFn: () => api<{ data: any[] }>('/hardware/label-printers').then((r) => r.data) });
  const d = overview.data;
  const jobs: any[] = d?.recentJobs ?? [];
  return <div>
    <PageHeader title="Label Printing Hub" subtitle="Design product labels, manage templates and send print batches to your label printers." actions={<Link to="/labels/batch" className="inline-flex items-center gap-2 rounded-sm bg-brand-500 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-600"><Icon name="printer" className="h-4 w-4" />New print batch</Link>} />
    <div className="mb-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      <Stat label="Labels sent today" value={d?.labelsToday ?? '—'} hint={`${d?.batchesToday ?? 0} direct printer batches`} color="purple" icon="barcode" />
      <Stat label="Saved templates" value={d?.templateCount ?? '—'} hint="Your reusable label layouts" color="blue" icon="file" />
      <Stat label="Printers ready" value={d?.printerCount ?? '—'} hint="Tested label printers" color="teal" icon="printer" />
      <Stat label="Print windows opened" value={d?.dialogCount ?? '—'} hint="Browser label print windows launched today" color="yellow" icon="tag" />
    </div>
    <div className="mb-4 grid gap-3 lg:grid-cols-3">
      <Card title="Sticky Product & Shelf Tags" className="h-full"><Badge tone="blue">Sticky label</Badge><span className="float-right text-xs text-ink-500">50 × 30 mm</span><h2 className="mt-2 font-semibold">Barcode and shelf labels</h2><p className="mt-1 min-h-10 text-sm text-ink-500">Adhesive stickers for products, packs, produce and shelf rails.</p><div className="mt-3 flex justify-between border-t border-ink-100 pt-3 dark:border-ink-800"><Link className="text-sm text-brand-600 underline" to="/labels/designer?preset=0">Open in designer</Link><Link className="rounded bg-brand-600 px-3 py-1.5 text-xs font-semibold text-white" to="/labels/batch">Select products</Link></div></Card>
      <Card title="Supermarket & Retail Promos" className="h-full"><Badge tone="amber">Promo tag</Badge><span className="float-right text-xs text-ink-500">100 × 70 mm</span><h2 className="mt-2 font-semibold">Promotional price tags</h2><p className="mt-1 min-h-10 text-sm text-ink-500">Bold sale labels with original pricing and promotion headlines.</p><div className="mt-3 flex justify-between border-t border-ink-100 pt-3 dark:border-ink-800"><Link className="text-sm text-brand-600 underline" to="/labels/templates">Browse promo tags</Link><Link className="rounded bg-brand-600 px-3 py-1.5 text-xs font-semibold text-white" to="/labels/designer?preset=1">Create promo</Link></div></Card>
      <Card title="Wholesale Case & Bulk Labels" className="h-full"><Badge tone="green">Wholesale case</Badge><span className="float-right text-xs text-ink-500">100 × 150 mm</span><h2 className="mt-2 font-semibold">Carton and pallet labels</h2><p className="mt-1 min-h-10 text-sm text-ink-500">Outer-case labels with pack details and wholesale pricing.</p><div className="mt-3 flex justify-between border-t border-ink-100 pt-3 dark:border-ink-800"><Link className="text-sm text-brand-600 underline" to="/labels/templates">View case templates</Link><Link className="rounded bg-brand-600 px-3 py-1.5 text-xs font-semibold text-white" to="/labels/designer?preset=2">Print cartons</Link></div></Card>
    </div>
    <div className="grid gap-4 lg:grid-cols-[290px_1fr]">
      <Card title="Connected Printers" actions={<Link className="text-xs text-brand-600 underline" to="/settings/hardware">Configure</Link>}>
        {printers.isLoading ? <Loading /> : (printers.data ?? []).length ? <div className="space-y-2">{printers.data!.slice(0, 6).map((p: any) => <div key={p._id} className="flex items-center justify-between rounded border border-ink-100 p-2 text-sm dark:border-ink-800"><div><div className="font-medium">{p.name}</div><div className="text-xs text-ink-500">{p.connection} · {String(p.language ?? 'zpl').toUpperCase()}</div></div><Badge tone={p.online ? 'green' : 'amber'}>{p.online ? 'Ready' : 'Check setup'}</Badge></div>)}</div> : <p className="text-sm text-ink-500">No label printer configured. You can still use the browser print window.</p>}
        <Link to="/settings/hardware" className="mt-3 inline-block text-xs text-brand-600 underline">Add or test a printer</Link>
      </Card>
      <Card title="Recent Print Jobs" actions={<Link className="text-xs text-brand-600 underline" to="/labels/jobs">View full history</Link>}>
        {jobs.length ? <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr><th className="border-b p-2 text-left text-xs text-ink-500">Batch</th><th className="border-b p-2 text-left text-xs text-ink-500">Template</th><th className="border-b p-2 text-left text-xs text-ink-500">Type</th><th className="border-b p-2 text-right text-xs text-ink-500">Labels</th><th className="border-b p-2 text-left text-xs text-ink-500">Action</th></tr></thead><tbody>{jobs.map((j: any) => <tr key={j._id}><td className="border-b p-2"><div className="font-medium">{j.name}</div><div className="text-xs text-ink-500">{dateTime(j.createdAt)}</div></td><td className="border-b p-2">{j.templateName ?? 'Custom batch'}</td><td className="border-b p-2"><Badge tone={j.category === 'promo' ? 'amber' : j.category === 'wholesale' ? 'green' : 'blue'}>{j.category}</Badge></td><td className="border-b p-2 text-right tabular-nums">{j.labelCount}</td><td className="border-b p-2">{j.items?.length ? <button className="text-xs text-brand-600 underline" onClick={() => { try { localStorage.setItem('afey.labelReprint', JSON.stringify(j)); } catch { /* storage unavailable */ } window.location.assign('/labels/batch'); }}>Load batch</button> : <span className="text-xs text-ink-400">—</span>}</td></tr>)}</tbody></table></div> : <p className="text-sm text-ink-500">No label batches have been printed yet.</p>}
      </Card>
    </div>
  </div>;
}

function LabelTemplateDesigner() {
  const [params] = useSearchParams();
  const qc = useQueryClient();
  const toast = useToast();
  const { can } = useAuth();
  const list = useQuery({ queryKey: ['label-templates'], queryFn: () => api<{ data: SavedLabelTemplate[] }>('/hardware/labels/templates').then((r) => r.data) });
  const [draft, setDraft] = useState<SavedLabelTemplate>(() => ({ ...LABEL_PRESETS[0]!, _id: undefined, name: 'New label template', category: 'sticky', sheetOrientation: 'portrait' }));
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const canvasRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ index: number; clientX: number; clientY: number; x: number; y: number } | null>(null);
  const id = params.get('id');
  const presetIndex = Number(params.get('preset'));
  useEffect(() => {
    if (loaded) return;
    if (id && list.data) {
      const found = list.data.find((t) => t._id === id);
      if (found) setDraft({ ...found, sheetOrientation: found.sheetOrientation ?? 'portrait', sheetPositions: found.sheetPositions ?? [], fields: { ...DEFAULT_LABEL_FIELDS, ...found.fields } });
      setLoaded(true);
    } else if (params.has('preset') && Number.isInteger(presetIndex) && LABEL_PRESETS[presetIndex]) {
      setDraft({ ...LABEL_PRESETS[presetIndex]!, _id: undefined });
      setLoaded(true);
    } else if (!id) setLoaded(true);
  }, [id, list.data, loaded, params, presetIndex]);
  const update = (patch: Partial<SavedLabelTemplate>) => setDraft((d) => ({ ...d, ...patch }));
  const updateField = (key: keyof LabelFields, value: boolean) => setDraft((d) => ({ ...d, fields: { ...d.fields, [key]: value } }));
  const sample: LabelRow = { key: 'preview', p: { _id: 'preview', name: 'Kabras White Sugar 2kg', description: 'Fine white sugar, packed in Kenya', sku: 'SKU-1042', baseUnit: 'pc', attributes: { department: 'Dry Groceries' } }, unitCode: 'pc', unitName: 'Piece', factor: 1, code: '616110010421', priceCents: 29500, copies: 1, on: true };
  const page = sheetDimensions(draft);
  const sheetPositions = draft.mediaType === 'sheet' ? sheetPositionsOf(draft) : [];
  const canvasRows = sheetPositions.map((_, index) => ({ ...sample, key: `preview-${index}` }));
  const previewHtml = templateLabelsHtml(draft.mediaType === 'sheet' ? canvasRows : [sample], { ...draft, sheetPositions }, true);
  const dragTo = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current, rect = canvasRef.current?.getBoundingClientRect();
    if (!drag || !rect) return;
    const x = Math.max(0, Math.min(page.width - draft.widthMm, drag.x + ((event.clientX - drag.clientX) / rect.width) * page.width));
    const y = Math.max(0, Math.min(page.height - draft.heightMm, drag.y + ((event.clientY - drag.clientY) / rect.height) * page.height));
    setDraft((current) => ({ ...current, sheetPositions: (current.sheetPositions?.length ? current.sheetPositions : defaultSheetPositions(current)).map((p, i) => i === drag.index ? { x, y } : p) }));
  };
  const save = async () => {
    if (!can('products.manage')) { toast.error('Saving templates needs products.manage permission'); return; }
    setBusy(true);
    try {
      const r = draft._id
        ? await api<{ data: SavedLabelTemplate }>(`/hardware/labels/templates/${draft._id}`, { method: 'PUT', body: draft })
        : await api<{ data: SavedLabelTemplate }>('/hardware/labels/templates', { body: draft });
      setDraft(r.data);
      await qc.invalidateQueries({ queryKey: ['label-templates'] });
      await qc.invalidateQueries({ queryKey: ['labels-overview'] });
      toast.success('Label template saved');
    } catch (e) { toast.error(e); }
    finally { setBusy(false); }
  };
  const testPrint = () => printHtmlString(templateLabelsHtml([sample], draft)).catch((e) => toast.error(e));
  return <div>
    <PageHeader title="Label Designer" subtitle="Build reusable product labels with live catalog fields and a print-size preview." actions={<><Button variant="secondary" onClick={testPrint}>Test print</Button><Button onClick={save} loading={busy}><Icon name="save" className="h-4 w-4" />Save template</Button></>} />
    <div className="grid gap-4 xl:grid-cols-[220px_minmax(0,1fr)_260px]">
      <Card title="POS Data Fields"><p className="mb-3 text-xs text-ink-500">Select the product information to print.</p><div className="space-y-3">{([['name', 'Product name'], ['description', 'Product description'], ['price', 'Selling price'], ['wasPrice', 'Promo / was price'], ['barcode', 'EAN-13 / Code-128'], ['sku', 'SKU'], ['unit', 'Selling unit (piece, kg, etc.)'], ['caseQty', 'Case / pack quantity'], ['batchExpiry', 'Batch and expiry']] as [keyof LabelFields, string][]).map(([key, label]) => <div key={key} className="border-b border-ink-100 pb-2 dark:border-ink-800"><Checkbox label={label} checked={draft.fields[key]} onChange={(v) => updateField(key, v)} /></div>)}</div><div className="mt-4"><div className="label">Sample product</div><div className="rounded border p-2 text-sm"><strong>{sample.p.name}</strong><div className="text-xs text-ink-500">{sample.p.sku} · Unit: Piece · {money(sample.priceCents)}</div></div></div></Card>
      <div className="min-h-[540px] rounded border border-dotted border-ink-300 bg-[#f4f7fb] p-5 dark:bg-ink-900"><div className="mx-auto mb-5 max-w-fit rounded-full border bg-white px-4 py-2 text-xs text-ink-500">{draft.mediaType === 'sheet' ? `A4 ${draft.sheetOrientation} · ${sheetPositions.length} tags per page · drag tags to position` : `${draft.widthMm} × ${draft.heightMm} mm · ${draft.mediaType.replace('_', ' ')} · live preview`}</div>
        {draft.mediaType === 'sheet' ? <div ref={canvasRef} className="relative mx-auto w-full max-w-[390px] touch-none overflow-hidden border border-slate-300 bg-white shadow-lg" style={{ aspectRatio: `${page.width} / ${page.height}` }} onPointerMove={dragTo} onPointerUp={() => { dragRef.current = null; }} onPointerCancel={() => { dragRef.current = null; }}>
          {sheetPositions.map((position, index) => <div key={index} role="button" tabIndex={0} aria-label={`Drag tag ${index + 1} on the A4 sheet`} onPointerDown={(event) => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); dragRef.current = { index, clientX: event.clientX, clientY: event.clientY, x: position.x, y: position.y }; }} onKeyDown={(event) => { const delta = event.shiftKey ? 5 : 1; const move = { ArrowLeft: [-delta, 0], ArrowRight: [delta, 0], ArrowUp: [0, -delta], ArrowDown: [0, delta] }[event.key]; if (!move) return; event.preventDefault(); setDraft((current) => ({ ...current, sheetPositions: (current.sheetPositions?.length ? current.sheetPositions : defaultSheetPositions(current)).map((p, i) => i === index ? { x: Math.max(0, Math.min(page.width - current.widthMm, p.x + move[0]!)), y: Math.max(0, Math.min(page.height - current.heightMm, p.y + move[1]!)) } : p) })); }} className="absolute cursor-move border border-dashed border-blue-500/70 bg-white p-[1px] hover:bg-blue-50 focus:outline focus:outline-2 focus:outline-blue-600" style={{ left: `${position.x / page.width * 100}%`, top: `${position.y / page.height * 100}%`, width: `${draft.widthMm / page.width * 100}%`, height: `${draft.heightMm / page.height * 100}%` }}><div className="flex h-full flex-col overflow-hidden border border-slate-400 bg-white p-1 text-left"><span className="truncate text-[7px] font-bold leading-tight text-slate-900">{sample.p.name}</span><span className="mt-0.5 truncate text-[5px] leading-tight text-slate-600">{sample.p.description}</span><span className="mt-auto text-right text-[9px] font-extrabold leading-none" style={{ color: draft.color }}>{money(sample.priceCents)}</span><span className="mt-1 h-3 w-[72%]" style={{ backgroundImage: 'repeating-linear-gradient(90deg,#111827 0 1px,transparent 1px 2px,#111827 2px 4px,transparent 4px 6px)' }} /></div><span className="absolute left-0 top-0 rounded-br bg-blue-600 px-1 text-[7px] font-semibold text-white">{index + 1}</span></div>)}
        </div> : <iframe title="Designed label preview" srcDoc={previewHtml} sandbox="" className="mx-auto h-[390px] w-full max-w-[700px] rounded border border-ink-200 bg-white" />}</div>
      <Card title="Label Stock & Size"><Field label="Template name"><Input maxLength={60} value={draft.name} onChange={(e) => update({ name: e.target.value })} /></Field><div className="mt-3 grid grid-cols-2 gap-2"><Field label="Width (mm)"><Input type="number" min={20} max={200} value={draft.widthMm} onChange={(e) => update({ widthMm: Math.max(20, Math.min(200, Number(e.target.value) || 20)) })} /></Field><Field label="Height (mm)"><Input type="number" min={10} max={200} value={draft.heightMm} onChange={(e) => update({ heightMm: Math.max(10, Math.min(200, Number(e.target.value) || 10)) })} /></Field></div><Field label="Label type"><Select value={draft.category} onChange={(e) => update({ category: e.target.value as SavedLabelTemplate['category'] })} options={[{ value: 'sticky', label: 'Sticky label' }, { value: 'promo', label: 'Promo tag' }, { value: 'wholesale', label: 'Wholesale case' }]} /></Field><Field label="Media type"><Select value={draft.mediaType} onChange={(e) => update({ mediaType: e.target.value as SavedLabelTemplate['mediaType'] })} options={[{ value: 'thermal_gap', label: 'Thermal label roll (gap)' }, { value: 'thermal_roll', label: 'Continuous thermal roll' }, { value: 'cardstock', label: 'Promotional cardstock' }, { value: 'sheet', label: 'A4 shelf price tags' }]} /></Field>{draft.mediaType === 'sheet' && <><Field label="A4 orientation"><Select value={draft.sheetOrientation} onChange={(e) => update({ sheetOrientation: e.target.value as SavedLabelTemplate['sheetOrientation'], sheetPositions: [] })} options={[{ value: 'portrait', label: 'Portrait · 210 × 297 mm' }, { value: 'landscape', label: 'Landscape · 297 × 210 mm' }]} /></Field><p className="text-xs text-ink-500">Drag each dashed tag to the position you want. The saved positions are reused on every printed page.</p><Button size="sm" variant="secondary" onClick={() => update({ sheetPositions: [] })}>Reset to even spacing</Button></>}<Field label="Design"><Select value={draft.design} onChange={(e) => update({ design: e.target.value as LabelDesign })} options={[{ value: 'supermarket', label: 'Supermarket promo' }, { value: 'medicine', label: 'Fresh / pharmacy' }, { value: 'clean', label: 'Minimal clean' }]} /></Field><div className="mt-3"><div className="label">Accent colour</div><div className="flex gap-2">{(['red', 'blue', 'green', 'purple', 'yellow', 'black'] as const).map((color) => <button key={color} type="button" aria-label={`${color} accent`} onClick={() => update({ color })} className={`h-7 w-7 rounded border-2 ${draft.color === color ? 'border-ink-900' : 'border-white'}`} style={{ backgroundColor: color }} />)}</div></div>{draft.category === 'promo' && <Field className="mt-3" label="Promo headline"><Input maxLength={80} value={draft.headline} onChange={(e) => update({ headline: e.target.value })} /></Field>}</Card>
    </div>
  </div>;
}

function LabelTemplatePreview({ template, variant }: { template: SavedLabelTemplate; variant: number }) {
  const barcodeStyle = { backgroundImage: 'repeating-linear-gradient(90deg, #111827 0 1px, transparent 1px 3px, #111827 3px 4px, transparent 4px 6px, #111827 6px 8px, transparent 8px 10px)' };
  const accent = template.color === 'yellow' ? '#facc15' : template.color === 'blue' ? '#2563eb' : template.color === 'green' ? '#059669' : template.color === 'black' ? '#1f2937' : '#dc2626';
  const frame = 'flex h-[138px] items-center justify-center rounded bg-slate-100 p-3 dark:bg-ink-800';
  if (template.mediaType === 'sheet') return <div className={frame}><div className="grid h-full max-h-[116px] w-[78px] grid-cols-2 content-start gap-1 border border-slate-300 bg-white p-1 shadow-sm">{Array.from({ length: 8 }, (_, i) => <div key={i} className="flex h-5 flex-col justify-between overflow-hidden border border-slate-300 px-0.5 py-0.5 text-[4px] leading-none"><span className="truncate font-bold text-slate-800">Fresh Milk 500ml</span><span className="text-right font-extrabold" style={{ color: accent }}>Ksh 65</span><span className="h-1.5 w-5" style={barcodeStyle} /></div>)}</div><span className="ml-2 text-[8px] font-semibold text-slate-600">A4 SHEET</span></div>;
  if (variant === 0) return <div className={frame}><div className="w-[78%] rounded-sm border border-slate-500 bg-white px-2.5 py-2 shadow-sm"><div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-slate-900"><span className="truncate">Fresh Milk 500ml</span><span className="shrink-0">Ksh 65</span></div><div className="mt-0.5 text-[8px] text-slate-600">Unit: Bottle</div><div className="mt-1.5 h-6 w-14" style={barcodeStyle} /><div className="font-mono text-[8px] tracking-wide text-slate-700">616110040120</div></div></div>;
  if (variant === 1) return <div className={frame}><div className="w-[82%] overflow-hidden rounded-sm border-2 border-red-600 bg-white"><div className="flex h-5 items-center justify-between bg-red-600 px-2 text-[8px] font-bold text-white"><span>SAVE 20%</span><span className="rounded-sm bg-yellow-300 px-1.5 text-[7px] text-slate-900">PROMO</span></div><div className="flex items-center justify-between gap-2 px-2.5 py-2"><span className="truncate text-[11px] font-semibold text-slate-900">Sugar 2kg</span><b className="shrink-0 text-[17px] leading-none text-red-600">Ksh 295</b></div></div></div>;
  if (variant === 2) return <div className={frame}><div className="w-[82%] overflow-hidden rounded-sm border border-slate-500 bg-white"><div className="flex items-center justify-between bg-slate-800 px-2 py-1 text-[7px] font-bold text-white"><span>CASE × 24</span><span>WHL-2084</span></div><div className="flex items-center justify-between gap-2 px-2.5 pt-2"><span className="truncate text-[11px] font-semibold text-slate-900">Cooking Oil 2L</span><b className="shrink-0 text-[13px] text-slate-900">Ksh 3,720</b></div><div className="px-2.5 pb-2 text-[8px] text-slate-500">Batch #K26-09</div></div></div>;
  if (variant === 3) return <div className={frame}><div className="w-[78%] rounded-sm border border-slate-500 bg-white px-2.5 py-2"><div className="flex items-center justify-between text-[11px] font-semibold text-slate-900"><span>Red Tomatoes</span><span className="font-mono text-[8px] font-normal">1.50 kg</span></div><div className="mt-2 border-t border-slate-200 pt-1.5"><div className="flex items-center justify-between text-[9px] text-slate-600"><span>Packed Dec 9</span><b className="text-[14px] text-slate-900">Ksh 180</b></div></div></div></div>;
  if (variant === 4) return <div className={frame}><div className="w-[82%] rounded-sm border-2 border-slate-900 px-2.5 py-2 shadow-sm" style={{ backgroundColor: accent }}><div className="text-[7px] font-semibold uppercase tracking-wide text-slate-900">CLEARANCE · BUY 2 GET 1</div><div className="mt-1 truncate text-[15px] font-bold leading-tight text-slate-900">Biscuits Family Pack</div><div className="mt-1 text-[13px] font-bold text-slate-900">Ksh 140.00</div></div></div>;
  if (variant === 5) return <div className={frame}><div className="w-[86%] rounded-sm border border-blue-500 bg-white px-2.5 py-2"><div className="text-[11px] font-semibold text-blue-700">Tiered Wholesale Pricing</div><div className="mt-1.5 space-y-1 text-[8px] text-slate-700"><div className="flex justify-between"><span>1–4 Cases</span><b>Ksh 3,720</b></div><div className="flex justify-between"><span>5+ Cases</span><b>Ksh 3,550</b></div></div></div></div>;
  return <div className={frame}><div className="w-[80%] rounded-sm border bg-white p-2.5 shadow-sm" style={{ borderColor: accent }}><div className="truncate text-[11px] font-semibold text-slate-900">{template.name}</div><div className="mt-2 flex items-center justify-between"><span className="text-[8px] text-slate-500">Sample product</span><b className="text-[14px]" style={{ color: accent }}>Ksh 295</b></div><div className="mt-1.5 h-4 w-12" style={barcodeStyle} /></div></div>;
}

const LABEL_TEMPLATE_DESCRIPTIONS = [
  'Compact adhesive tag for bottles, packets, and shelf edges.',
  'Bold red header with Was/Now pricing for aisle endcaps.',
  'Outer-box label with unit count, batch number, and case price.',
  'Weight-based adhesive sticker with pack date and price per kg.',
  'High-contrast yellow tag for BOGO deals and short-dated markdowns.',
  'Shows single-carton vs. pallet volume discounts for cash-and-carry.',
  'A4 page with up to 18 shelf price tags, product descriptions, bold prices and barcodes.',
  'A4 page of red promotional price tags with space for the old price and weekly offer headline.',
  'Large black and white aisle cards placed across portrait A4 pages.',
  'A landscape A4 sheet of fresh produce and shelf prices.',
];

function LabelTemplateLibrary() {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const templates = useQuery({ queryKey: ['label-templates'], queryFn: () => api<{ data: SavedLabelTemplate[] }>('/hardware/labels/templates').then((r) => r.data) });
  const [category, setCategory] = useState<'all' | SavedLabelTemplate['category']>('all');
  const [paperSize, setPaperSize] = useState('all');
  const useTemplate = (t: SavedLabelTemplate) => {
    try { localStorage.setItem('afey.labelTemplate', JSON.stringify(t)); window.location.assign('/labels/batch'); }
    catch { toast.error('This browser cannot save the selected template'); }
  };
  const remove = async (t: SavedLabelTemplate) => {
    if (!t._id || !window.confirm('Delete the template "' + t.name + '"?')) return;
    try { await api('/hardware/labels/templates/' + t._id, { method: 'DELETE' }); await qc.invalidateQueries({ queryKey: ['label-templates'] }); await qc.invalidateQueries({ queryKey: ['labels-overview'] }); toast.success('Template deleted'); }
    catch (e) { toast.error(e); }
  };
  const cards = [...LABEL_PRESETS.map((t, i) => ({ ...t, presetIndex: i })), ...(templates.data ?? []).map((t) => ({ ...t, presetIndex: -1 }))];
  const counts = {
    all: cards.length,
    sticky: cards.filter((t) => t.category === 'sticky').length,
    promo: cards.filter((t) => t.category === 'promo').length,
    wholesale: cards.filter((t) => t.category === 'wholesale').length,
  };
  const filters: { key: 'all' | SavedLabelTemplate['category']; label: string; count: number }[] = [
    { key: 'all', label: 'All Templates', count: counts.all },
    { key: 'sticky', label: 'Sticky Shelf & Barcode', count: counts.sticky },
    { key: 'promo', label: 'Supermarket Promo', count: counts.promo },
    { key: 'wholesale', label: 'Wholesale & Carton', count: counts.wholesale },
  ];
  const sizes = [...new Set(cards.map((t) => t.widthMm + 'x' + t.heightMm))].sort((a, b) => {
    const [aw, ah] = a.split('x').map(Number);
    const [bw, bh] = b.split('x').map(Number);
    return aw! * ah! - bw! * bh!;
  });
  const visible = cards.filter((t) =>
    (category === 'all' || t.category === category) &&
    (paperSize === 'all' || (t.widthMm + 'x' + t.heightMm) === paperSize));
  const description = (index: number, t: SavedLabelTemplate) => index >= 0
    ? LABEL_TEMPLATE_DESCRIPTIONS[index]
    : (t.category === 'promo' ? 'Promotional' : t.category === 'wholesale' ? 'Carton and bulk' : 'Retail shelf') + ' label, ready to customize for your products.';
  return <div>
    <PageHeader title="Promotional & Shelf Label Library" subtitle="Choose a ready layout or customize and save your own." actions={<Link className="inline-flex items-center gap-2 rounded-sm bg-brand-500 px-4 py-2 text-sm font-semibold text-white" to="/labels/designer">New blank template</Link>} />
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Filter label templates">
        {filters.map((f) => <button key={f.key} type="button" role="tab" aria-selected={category === f.key} onClick={() => setCategory(f.key)}
          className={'rounded-md border px-3 py-2 text-xs font-semibold transition ' + (category === f.key ? 'border-brand-600 bg-brand-600 text-white' : 'border-ink-200 bg-white text-ink-700 hover:bg-ink-50 dark:border-ink-700 dark:bg-ink-900 dark:text-ink-200')}>{f.label} ({f.count})</button>)}
      </div>
      <select aria-label="Filter by paper size" value={paperSize} onChange={(e) => setPaperSize(e.target.value)}
        className="h-9 min-w-36 rounded-md border border-ink-200 bg-white px-3 text-xs font-medium text-ink-700 dark:border-ink-700 dark:bg-ink-900 dark:text-ink-200">
        <option value="all">All Paper Sizes</option>
        {sizes.map((size) => <option key={size} value={size}>{size.replace('x', ' × ')} mm</option>)}
      </select>
    </div>
    {templates.isLoading ? <Loading /> : visible.length ? <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
      {visible.map((t) => <Card key={t._id ?? 'preset-' + t.presetIndex} className="h-full">
        <LabelTemplatePreview template={t} variant={t.presetIndex} />
        <div className="mt-3 flex items-center justify-between">
          <Badge tone={t.category === 'promo' ? 'amber' : t.category === 'wholesale' ? 'green' : 'blue'}>{t.category === 'promo' ? 'Promo tag' : t.category === 'wholesale' ? 'Wholesale case' : 'Sticky label'}</Badge>
          <span className="font-mono text-[10px] text-ink-500">{t.widthMm} × {t.heightMm}mm{t.mediaType === 'sheet' ? ' · A4 sheet' : ''}</span>
        </div>
        <h2 className="mt-1.5 text-sm font-semibold leading-snug">{t.name}</h2>
        <p className="mt-1 min-h-9 text-[11px] leading-relaxed text-ink-500">{description(t.presetIndex, t)}</p>
        <div className="mt-2 flex items-center justify-between border-t border-ink-100 pt-2 dark:border-ink-800">
          {t.presetIndex >= 0
            ? <Link className="text-[11px] font-medium text-brand-600 hover:underline" to={'/labels/designer?preset=' + t.presetIndex}>Customize</Link>
            : <Link className="text-[11px] font-medium text-brand-600 hover:underline" to={'/labels/designer?id=' + t._id}>Customize</Link>}
          <div className="flex items-center gap-1.5">
            {t._id && can('products.manage') && <Button size="sm" variant="ghost" onClick={() => remove(t)}>Delete</Button>}
            <Button size="sm" onClick={() => useTemplate(t)}>Use template</Button>
          </div>
        </div>
      </Card>)}
    </div> : <Card><div className="py-8 text-center text-sm text-ink-500">No templates match these filters.</div></Card>}
  </div>;
}
function LabelJobHistory() {
  const [page, setPage] = useState(1);
  const toast = useToast();
  const jobs = useQuery({ queryKey: ['label-jobs', page], queryFn: () => api<{ data: any[]; total: number; page: number; limit: number }>('/hardware/labels/jobs', { query: { page, limit: 25 } }) });
  const loadBatch = async (id: string) => {
    try {
      const job = await api<{ data: any }>(`/hardware/labels/jobs/${id}`).then((r) => r.data);
      localStorage.setItem('afey.labelReprint', JSON.stringify(job));
      window.location.assign('/labels/batch');
    } catch (e) { toast.error(e); }
  };
  const rows = jobs.data?.data ?? [];
  const total = jobs.data?.total ?? 0;
  return <div><PageHeader title="Label Print History" subtitle="Review recent print batches or reload their saved product snapshot into the queue." actions={<Link className="rounded-sm bg-brand-500 px-4 py-2 text-sm font-semibold text-white" to="/labels/batch">New print batch</Link>} />
    {jobs.isError && <ErrorBox error={jobs.error} />}
    <Card>
      {jobs.isLoading ? <Loading /> : rows.length ? <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr>{['Batch', 'Template', 'Type', 'Labels', 'Printer', 'Status', 'Action'].map((h) => <th key={h} className="border-b p-2 text-left text-xs text-ink-500">{h}</th>)}</tr></thead><tbody>{rows.map((j: any) => <tr key={j._id}><td className="border-b p-2"><div className="font-medium">{j.name}</div><div className="text-xs text-ink-500">{dateTime(j.createdAt)}{j.error ? ` · ${j.error}` : ''}</div></td><td className="border-b p-2">{j.templateName ?? 'Custom batch'}</td><td className="border-b p-2"><Badge tone={j.category === 'promo' ? 'amber' : j.category === 'wholesale' ? 'green' : 'blue'}>{j.category}</Badge></td><td className="border-b p-2 tabular-nums">{j.labelCount}</td><td className="border-b p-2">{j.printer ?? '—'}</td><td className="border-b p-2"><StatusBadge status={j.status} /></td><td className="border-b p-2">{j.productCount > 0 && <Button size="sm" variant="secondary" onClick={() => loadBatch(j._id)}>Load batch</Button>}</td></tr>)}</tbody></table></div> : <p className="py-8 text-center text-sm text-ink-500">No print jobs have been recorded yet.</p>}
      <div className="mt-3 flex items-center justify-between text-xs text-ink-500"><span>{total ? `Page ${page} · ${total} print jobs` : 'No jobs'}</span><div className="flex gap-2"><Button size="sm" variant="secondary" disabled={page <= 1 || jobs.isLoading} onClick={() => setPage((p) => Math.max(1, p - 1))}>Previous</Button><Button size="sm" variant="secondary" disabled={page * 25 >= total || jobs.isLoading} onClick={() => setPage((p) => p + 1)}>Next</Button></div></div>
    </Card>
  </div>;
}

export function LabelsPage({ mode = 'hub' }: { mode?: string }) {
  const [template] = useState<SavedLabelTemplate | undefined>(() => {
    if (mode !== 'batch') return undefined;
    try { return JSON.parse(localStorage.getItem('afey.labelTemplate') ?? 'null') || undefined; } catch { return undefined; }
  });
  return <div className="max-w-[1400px]">{mode !== 'templates' && <LabelViewNav mode={mode} />}{mode === 'designer' ? <LabelTemplateDesigner /> : mode === 'batch' ? <LabelBatchQueue template={template} /> : mode === 'jobs' ? <LabelJobHistory /> : mode === 'templates' ? <LabelTemplateLibrary /> : <LabelHub />}</div>;
}
