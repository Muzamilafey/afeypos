import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { api, newRequestId } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useList, useLocations } from '../../lib/hooks';
import { dateTime, money, qty } from '../../lib/format';
import { DataTable } from '../../components/DataTable';
import { ProductPicker } from '../../components/ProductPicker';
import { Badge, Button, Card, Checkbox, ErrorBox, Field, Input, Loading, Modal, PageHeader, Select, StatusBadge, useConfirm, useToast } from '../../components/ui';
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
  const q = useQuery({ queryKey: ['stocktake', id], queryFn: () => api<{ data: any }>(`/inventory/stocktakes/${id}`).then((r) => r.data) });
  const [counts, setCounts] = useState<Record<string, string>>({});
  const [filter, setFilter] = useState('');
  if (!q.data) return <Modal open onClose={onClose} title="Stocktake"><Loading /></Modal>;
  const st = q.data;
  const save = async () => {
    const entries = Object.entries(counts).filter(([, v]) => v !== '').map(([productId, v]) => ({ productId, countedQty: Number(v) }));
    if (entries.length) await api(`/inventory/stocktakes/${id}/counts`, { method: 'PATCH', body: { counts: entries } });
    await q.refetch();
    setCounts({});
  };
  return (
    <Modal open onClose={onClose} title={`Stocktake ${st.number}`} size="xl" footer={st.status === 'counting' ? <><Button variant="secondary" onClick={() => save().then(() => toast.success('Counts saved')).catch(toast.error)}>Save counts</Button><Button onClick={async () => {
      if (!(await confirm({ title: 'Post stocktake?', message: 'Variances will be posted as stock adjustments. Uncounted items are left unchanged.', confirmLabel: 'Post' }))) return;
      try { await save(); const r = await api<{ data: any }>(`/inventory/stocktakes/${id}/post`, { body: {} }); toast.success(`Posted ${r.data.variances.length} variances`); onClose(); } catch (e) { toast.error(e); }
    }}>Post variances</Button></> : undefined}>
      <Input className="mb-2 max-w-xs" placeholder="Filter" value={filter} onChange={(e) => setFilter(e.target.value)} />
      <table className="min-w-full text-sm"><thead><tr><th className="th">Product</th><th className="th num">Expected</th><th className="th num">Counted</th><th className="th num">Variance</th></tr></thead>
        <tbody>{st.lines.filter((l: any) => !filter || l.productId?.name?.toLowerCase().includes(filter.toLowerCase()) || l.productId?.sku === filter).map((l: any) => {
          // Each line is keyed by its own product, so a count goes to that product only.
          const pid = String(l.productId?._id ?? l.productId);
          const counted = counts[pid] ?? (l.countedQty ?? '');
          const v = counted === '' ? null : Number(counted) - l.expectedQty;
          return <tr key={pid}><td className="td">{l.productId?.name ? <>{l.productId.name} <span className="text-ink-500">{l.productId.sku}</span></> : <span className="text-ink-500">Product no longer exists</span>}</td><td className="td num">{qty(l.expectedQty)}</td>
            <td className="td num">{st.status === 'counting' ? <Input className="ml-auto w-24 text-right" inputMode="decimal" aria-label={`Counted ${l.productId?.name ?? ''}`.trim()} value={counted} onChange={(e) => setCounts({ ...counts, [pid]: e.target.value })} /> : qty(l.countedQty)}</td>
            <td className={`td num ${v && v < 0 ? 'text-red-600' : v ? 'text-amber-600' : ''}`}>{v === null ? '' : qty(v)}</td></tr>;
        })}</tbody></table>
    </Modal>
  );
}

const escHtml = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const unitLine = (r: LabelRow) => (r.factor === 1 ? '' : `${r.unitName} · ${r.factor} ${r.p.baseUnit}`);

type LabelSize = 'standard' | 'half' | 'compact';
type LabelOutput = 'sticker' | 'shelf';
type LabelDesign = 'supermarket' | 'medicine' | 'clean';
type LabelColor = 'red' | 'blue' | 'green' | 'black';

/** Adhesive barcode labels or a styled price tag printed on ordinary 58/80 mm receipt paper. */
function labelsHtml(rows: LabelRow[], opts: { preview?: boolean; size?: LabelSize; output?: LabelOutput; design?: LabelDesign; color?: LabelColor; paperWidth?: 58 | 80; offerPercent?: number; offerName?: string } = {}) {
  const size = opts.size ?? 'standard';
  const output = opts.output ?? 'sticker';
  const design = opts.design ?? 'supermarket';
  const accent = ({ red: '#d8292f', blue: '#1681d2', green: '#16824b', black: '#202b37' } as const)[opts.color ?? 'red'];
  const printRows = (r: LabelRow) => Array.from({ length: opts.preview ? 1 : r.copies }, () => r);
  if (output === 'shelf') {
    const width = opts.paperWidth ?? 58;
    const body = rows.flatMap((r) => printRows(r).map(() => {
      const offer = Number(opts.offerPercent) > 0;
      const sale = offer ? Math.round(r.priceCents * (1 - Number(opts.offerPercent) / 100)) : r.priceCents;
      const barcode = /^[\x20-\x7e]+$/.test(r.code!) ? labelBarcodeSvg(r.code!, { heightMm: 8, maxWidthMm: width - 8 }) : '';
      const info = [r.p.sku, r.p.attributes?.department, unitLine(r)].filter(Boolean).join(' · ');
      return `<article class="tag ${design}"><header><b>${escHtml(offer ? opts.offerName || 'SPECIAL OFFER' : 'PRICE TAG')}</b><span>${offer ? 'OFFER' : 'AFĖY POS'}</span></header><main><div class="name">${escHtml(r.p.name)}</div><div class="info">${escHtml(info)}</div><div class="pricebox">${offer ? `<del>${money(r.priceCents)}</del>` : ''}<strong>${money(sale)}</strong>${r.unitCode ? `<small>per ${escHtml(r.unitCode)}</small>` : ''}</div></main><section class="barcode">${barcode}<div>${escHtml(r.code!)}</div></section></article>`;
    })).join('');
    const tagStyle = `.tag{width:${width}mm;height:40mm;box-sizing:border-box;border:1mm solid ${accent};border-radius:2mm;padding:1mm 2mm;display:flex;flex-direction:column;justify-content:space-between;overflow:hidden;color:#111;background:#fff;font-family:Arial,sans-serif}.tag header{background:${accent};color:#fff;margin:-1mm -2mm 1mm;padding:1mm 2mm;display:flex;justify-content:space-between;align-items:center;font-size:11px}.tag main{display:grid;grid-template-columns:1fr auto;gap:1mm;align-items:center}.tag .name{font-size:12px;font-weight:700;line-height:1.1;max-height:8mm;overflow:hidden}.tag .info{font-size:7px;color:#444;grid-column:1}.tag .pricebox{grid-column:2;grid-row:1/3;background:#fff3a5;border-left:1mm solid ${accent};padding:1mm 2mm;text-align:center;display:flex;flex-direction:column;min-width:20mm}.tag .pricebox strong{font-size:17px;line-height:1.1}.tag .pricebox del{font-size:8px;color:#555}.tag .pricebox small{font-size:6px}.tag .barcode{height:11mm;text-align:center;font:6px monospace;line-height:1}.tag .barcode svg{height:8mm;max-height:8mm;margin:0 auto}.tag .barcode div{white-space:nowrap}.tag.medicine{border-color:${opts.color === 'red' ? '#16824b' : accent}}.tag.medicine header{background:${opts.color === 'red' ? '#16824b' : accent}}.tag.clean{border-width:.4mm;border-radius:0}.tag.clean header{background:#fff;color:${accent};border-bottom:.5mm solid ${accent}}`;
    const style = `@page{size:${width}mm 40mm;margin:0}*{box-sizing:border-box}body{margin:0;font:10px Arial,sans-serif;${opts.preview ? 'background:#e9ebee;display:flex;flex-wrap:wrap;gap:8px;padding:8px' : ''}}.tag{${opts.preview ? 'box-shadow:0 1px 3px #0003;border-radius:4px' : 'page-break-after:always'}}${tagStyle}`;
    return `<!doctype html><html><head><meta charset="utf-8"><title>Shelf price tags</title><style>${style}</style></head><body>${body}</body></html>`;
  }
  const width = size === 'compact' ? 30 : 50;
  const height = size === 'half' ? 15 : size === 'compact' ? 20 : 30;
  const barHeight = size === 'half' ? 5 : 9;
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
      : '.l{padding:2mm}.n{font-size:10px}.u{font-size:8px;font-weight:600;text-transform:uppercase}.p{font-size:14px;font-weight:700}svg{height:9mm;margin:0.5mm auto 0}.c{font-size:8px}';
  const style = `@page{size:${width}mm ${height}mm;margin:0}body{margin:0;font:10px sans-serif;${opts.preview ? 'background:#e9ebee;display:flex;flex-wrap:wrap;gap:8px;padding:8px' : ''}}.l{width:${width}mm;height:${height}mm;box-sizing:border-box;border:.5mm solid ${accent};${opts.preview ? 'background:#fff;border-radius:4px;box-shadow:0 1px 3px #0003' : 'page-break-after:always'};text-align:center;overflow:hidden}${compactStyle}.n{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}svg{display:block;max-width:none}.c{white-space:nowrap}.barcode-error{color:#b91c1c;font-size:7px}.l.medicine{border-color:${accent};border-width:1mm}.l.clean{border-radius:0}.l.supermarket{border-radius:1.5mm;background:linear-gradient(180deg,${accent} 0 1mm,#fff 1mm)}`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>Labels</title><style>${style}</style></head><body>${body}</body></html>`;
}

type PrinterChoice = { id: string; label: string; group: string; via: 'browser' | 'bridge' | 'bridge-system' | 'server' | 'device'; name?: string; language?: 'zpl' | 'tspl' };

/**
 * Side panel to choose the printer and print the labels there: the print window on this PC, a printer through the
 * device bridge on this PC, a printer installed on the Afey POS computer, or a network label printer.
 */
function PrintLabelsPanel({ rows, onClose, canApplyOffer }: { rows: LabelRow[]; onClose: () => void; canApplyOffer: boolean }) {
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
  const [size, setSize] = useState<LabelSize>(saved.size === 'half' || saved.size === 'compact' ? saved.size : 'standard');
  const [output, setOutput] = useState<LabelOutput>('sticker');
  const [design, setDesign] = useState<LabelDesign>('supermarket');
  const [color, setColor] = useState<LabelColor>('red');
  const [paperWidth, setPaperWidth] = useState<58 | 80>(58);
  const [offer, setOffer] = useState(false);
  const [offerName, setOfferName] = useState('Special offer');
  const [offerPercent, setOfferPercent] = useState('10');
  const [offerEndsAt, setOfferEndsAt] = useState(() => new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 16));
  const [promotionApplied, setPromotionApplied] = useState(false);
  const [applyingOffer, setApplyingOffer] = useState(false);
  const [state, setState] = useState<{ state: 'printing' | 'done' | 'browser' | 'failed'; message?: string } | null>(null);
  const list = choices.data ?? [];
  const choice = list.find((c) => c.id === choiceId) ?? list[0];
  const direct = choice && choice.via !== 'browser';
  const total = rows.reduce((a, r) => a + r.copies, 0);
  const groups = [...new Set(list.map((c) => c.group))];
  const pct = Math.max(0, Math.min(90, Number(offerPercent) || 0));
  const offerPrice = (price: number) => Math.max(0, Math.round(price * (1 - pct / 100)));
  const items = rows.map((r) => ({ name: `${offer && promotionApplied ? `${offerName}: ` : ''}${r.p.name}`.slice(0, 60), unit: unitLine(r) || undefined, price: `KES ${((offer && promotionApplied ? offerPrice(r.priceCents) : r.priceCents) / 100).toFixed(2)}`, barcode: r.code!, copies: r.copies }));
  const unsupportedBarcodes = rows.filter((r) => !/^[\x20-\x7e]+$/.test(r.code ?? ''));
  const tooWideBarcodes = rows.filter((r) => {
    if (!r.code || !/^[\x20-\x7e]+$/.test(r.code)) return false;
    const maxWidthMm = output === 'shelf' ? paperWidth - 8 : size === 'compact' ? 28.7 : 46;
    const svg = labelBarcodeSvg(r.code, { heightMm: size === 'half' ? 5 : 9, maxWidthMm });
    return Number(/width="([0-9.]+)mm"/.exec(svg)?.[1] ?? 0) > maxWidthMm;
  });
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
    if (output === 'shelf' && choice.via !== 'browser') { toast.error('Choose “Print window on this computer” to print thermal shelf tags'); return; }
    if (offer && !promotionApplied) { toast.error('Apply the offer to POS before printing offer prices'); return; }
    if (unsupportedBarcodes.length) { toast.error('Some barcodes contain characters this label format cannot print. Edit them to use standard printable characters, then retry.'); return; }
    if (tooWideBarcodes.length) { toast.error(`Some barcodes are too wide for a scannable ${output === 'shelf' ? `${paperWidth} mm shelf tag` : size === 'compact' ? '30 mm compact label' : '50 mm label'}. Use a retail EAN/UPC or a shorter barcode.`); return; }
    try { localStorage.setItem('afey.labelPrinter', JSON.stringify({ id: choice.id, language, size })); } catch { /* ignore */ }
    if (direct && items.some((i) => !/^[A-Za-z0-9-]{1,40}$/.test(i.barcode))) { toast.error('A barcode has characters label printers cannot print: use the print window'); return; }
    setState({ state: 'printing' });
    try {
      if (choice.via === 'browser') {
        await printHtmlString(labelsHtml(rows, { size, output, design, color, paperWidth, offerPercent: offer && promotionApplied ? pct : 0, offerName }));
        setState({ state: 'browser' });
        return;
      }
      if (choice.via === 'bridge' || choice.via === 'bridge-system') {
        const payload = (await api<{ data: { payload: string } }>('/hardware/labels', { body: { language, size, items } })).data.payload;
        const base64 = btoa(unescape(encodeURIComponent(payload)));
        await bridge('/print/raw', choice.via === 'bridge' ? { printer: choice.name, base64 } : { systemPrinter: choice.name, base64 }, 20_000);
      } else {
        await api('/hardware/labels/print', { body: { language, size, items, ...(choice.via === 'server' ? { localPrinter: choice.name } : { deviceId: choice.name }) } });
      }
      setState({ state: 'done', message: `${total} labels sent to ${choice.label}` });
      toast.success(`${total} labels sent to ${choice.label}`);
    } catch (e: any) {
      setState({ state: 'failed', message: e?.message ?? 'The printer was not reached' });
    }
  };
  const sizeLabel = size === 'half' ? '50 × 15 mm' : size === 'compact' ? '30 × 20 mm' : '50 × 30 mm';
  const printDescription = output === 'shelf' ? `${paperWidth} mm roll shelf tags` : `${sizeLabel} labels`;
  return (
    <Modal open onClose={onClose} title="Print labels" subtitle={`${total} ${output === 'shelf' ? 'shelf tag' : 'label'}${total === 1 ? '' : 's'} · ${printDescription}`} icon="printer" size="lg"
      footer={<><Button variant="secondary" onClick={onClose}>Close</Button><Button loading={state?.state === 'printing'} disabled={!choice || unsupportedBarcodes.length > 0 || tooWideBarcodes.length > 0 || (offer && !promotionApplied) || (output === 'shelf' && choice.via !== 'browser')} onClick={print}><Icon name="printer" className="h-4 w-4" />Print {total} labels</Button></>}>
      <div className="space-y-4" data-testid="print-labels-panel">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Label type"><Select value={output} onChange={(e) => setOutput(e.target.value as LabelOutput)} options={[{ value: 'sticker', label: 'Barcode sticker' }, { value: 'shelf', label: 'Shelf price tag (thermal roll)' }]} /></Field>
          {output === 'shelf' ? <Field label="Thermal roll width"><Select value={String(paperWidth)} onChange={(e) => setPaperWidth(Number(e.target.value) as 58 | 80)} options={[{ value: '58', label: '58 mm roll' }, { value: '80', label: '80 mm roll' }]} /></Field>
            : <Field label="Sticker size"><Select value={size} onChange={(e) => setSize(e.target.value as LabelSize)} options={[{ value: 'standard', label: 'Standard · 50 × 30 mm' }, { value: 'half', label: 'Half height · 50 × 15 mm' }, { value: 'compact', label: 'Compact · 30 × 20 mm' }]} /></Field>}
          <Field label="Design"><Select value={design} onChange={(e) => setDesign(e.target.value as LabelDesign)} options={[{ value: 'supermarket', label: 'Supermarket price tag' }, { value: 'medicine', label: 'Medicine / clean' }, { value: 'clean', label: 'Minimal clean' }]} /></Field>
          <Field label="Accent colour"><Select value={color} onChange={(e) => setColor(e.target.value as LabelColor)} options={[{ value: 'red', label: 'Red' }, { value: 'blue', label: 'Blue' }, { value: 'green', label: 'Green' }, { value: 'black', label: 'Black' }]} /></Field>
        </div>
        {output === 'shelf' && <p className="text-xs text-ink-500">Prints one shelf tag per product on ordinary receipt-roll thermal printers. Choose the matching roll in the print dialog. Color accents show on color printers; monochrome thermal printers print them in gray.</p>}
        {output === 'shelf' && choice?.via !== 'browser' && <p className="text-xs text-amber-700">Choose “Print window on this computer” above for a receipt-roll thermal printer.</p>}
        <Field label="Printer">
          <select className="input" value={choice?.id ?? ''} onChange={(e) => { setChoiceId(e.target.value); const c = list.find((x) => x.id === e.target.value); if (c?.language) setLanguage(c.language); }} aria-label="Printer">
            {groups.map((g) => <optgroup key={g} label={g}>{list.filter((c) => c.group === g).map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}</optgroup>)}
          </select>
        </Field>
        {choices.isLoading && <p className="text-xs text-ink-500">Looking for printers…</p>}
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
          <iframe title="Label preview" srcDoc={labelsHtml(rows, { preview: true, size, output, design, color, paperWidth, offerPercent: offer ? pct : 0, offerName })} sandbox="" className="h-64 w-full rounded-md border border-ink-100 dark:border-ink-800" />
          {unsupportedBarcodes.length > 0 && <p className="mt-2 text-xs text-red-700">{unsupportedBarcodes.length} barcode{unsupportedBarcodes.length === 1 ? '' : 's'} contain unsupported characters and cannot be printed.</p>}
          {tooWideBarcodes.length > 0 && <p className="mt-2 text-xs text-red-700">{tooWideBarcodes.length} barcode{tooWideBarcodes.length === 1 ? '' : 's'} need a shorter code to keep the bars scannable at full width.</p>}
        </div>
      </div>
    </Modal>
  );
}

type LabelRow = { key: string; p: any; unitCode: string; unitName: string; factor: number; code: string | null; priceCents: number; copies: number; on: boolean };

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

export function LabelsPage() {
  const toast = useToast();
  const { can, has } = useAuth();
  const [rows, setRows] = useState<LabelRow[]>([]);
  const [error, setError] = useState<unknown>(null);
  const upd = (key: string, patch: Partial<LabelRow>) => setRows((all) => all.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const add = (p: any) => setRows((all) => [...all.filter((r) => r.p._id !== p._id), ...labelRows(p)]);
  const makeBarcode = async (r: LabelRow) => {
    try {
      const res = await api<{ data: { code: string } }>(`/products/${r.p._id}/unit-barcode`, { body: { unitCode: r.unitCode } });
      upd(r.key, { code: res.data.code });
      toast.success(`In-store barcode ${res.data.code} added to ${r.p.name} (${r.unitName})`);
    } catch (e) { setError(e); }
  };
  const printable = rows.filter((r) => r.on && r.code && r.copies > 0);
  const [panel, setPanel] = useState(false);
  const products = [...new Map(rows.map((r) => [r.p._id, r.p])).values()];
  return (
    <div className="max-w-4xl">
      <PageHeader title="Shelf labels & barcodes" subtitle="Print scannable barcode stickers, or styled shelf price tags on ordinary 58/80 mm thermal receipt rolls."
        actions={<Button onClick={() => setPanel(true)} disabled={!printable.length}><Icon name="printer" className="h-4 w-4" />Print {printable.reduce((a, r) => a + r.copies, 0) || ''} labels</Button>} />
      {panel && <PrintLabelsPanel rows={printable} onClose={() => setPanel(false)} canApplyOffer={can('prices.manage') && has('promotions')} />}
      <Card>
        <ProductPicker onPick={add} />
        <div className="mt-3 space-y-3" data-testid="label-rows">
          {products.map((p) => (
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
                    <span className="flex-1" />
                    <Input className="w-20" type="number" min={0} value={r.copies} onChange={(e) => upd(r.key, { copies: Math.max(0, Number(e.target.value) || 0) })} aria-label={`Copies of ${p.name} ${r.unitName}`} />
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        <ErrorBox error={error} />
      </Card>
    </div>
  );
}
