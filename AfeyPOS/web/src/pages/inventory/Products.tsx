import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { STANDARD_UNITS, type ProductField } from '@afeypos/shared';
import { api, download, newRequestId } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useList, useLocations } from '../../lib/hooks';
import { date, money, qty } from '../../lib/format';
import { DataTable } from '../../components/DataTable';
import { Badge, Button, Card, Checkbox, ErrorBox, Field, Input, Loading, Modal, MoneyInput, PageHeader, Select, useConfirm, useToast } from '../../components/ui';
import { Icon } from '../../components/icons';
import { EtimsItemClassPicker } from '../../components/EtimsItemClassPicker';
import { TremolHsCodePicker, type TremolHsCodeChoice } from '../../components/TremolHsCodePicker';

const FIELD_LABELS: Partial<Record<ProductField, string>> = {
  brand: 'Brand', dimensions: 'Dimensions', grade: 'Grade', specifications: 'Specifications', size: 'Size', color: 'Colour', material: 'Material', model: 'Model',
  genericName: 'Generic name', strength: 'Strength', dosageForm: 'Dosage form', abv: 'Alcohol % (ABV)', volumeMl: 'Volume (ml)', department: 'Department',
};
const FIELD_OPTIONS: Partial<Record<ProductField, string[]>> = {};
const FIELD_HINTS: Partial<Record<ProductField, string>> = {
  department: 'e.g. Fresh produce, Butchery, Dairy. Used for department sales reports.',
};
const ATTRIBUTE_FIELDS = Object.keys(FIELD_LABELS) as ProductField[];

export function ProductsPage() {
  const nav = useNavigate();
  const { can } = useAuth();
  const [page, setPage] = useState(1);
  const [params] = useSearchParams();
  const [q, setQ] = useState(params.get('q') ?? '');
  useEffect(() => setQ(params.get('q') ?? ''), [params]);
  const [filter, setFilter] = useState<string | null>(null);
  const list = useList(['products'], '/products', { page, q: q || undefined, limit: 25, lowStock: filter === 'lowStock' ? 'true' : undefined });
  const stats = useQuery({ queryKey: ['catalog-stats'], queryFn: () => api<{ data: Record<string, number> }>('/catalog/stats').then((r) => r.data) });
  const qc = useQueryClient();
  const [selected, setSelected] = useState<string[]>([]);
  const [actionProduct, setActionProduct] = useState<any | null>(null);
  const [selectingAll, setSelectingAll] = useState(false);
  const toast = useToast();
  const toggle = (id: string, on: boolean) => setSelected((x) => (on ? [...new Set([...x, id])] : x.filter((y) => y !== id)));
  const rows = (list.data?.data ?? []) as any[];
  const shown = rows.filter((r) => !filter || filter === 'lowStock'
    || (filter === 'noBarcode' && r.type === 'stock' && !r.barcodes?.length)
    || (filter === 'noPrice' && !r.prices?.retail)
    || (filter === 'weighedNoPlu' && r.soldByWeight && !r.plu)
    || (filter === 'belowCost' && r.costCents > 0 && r.prices?.retail > 0 && r.costCents > r.prices.retail));
  const selectAllMatching = async () => {
    setSelectingAll(true);
    try {
      const fetchPage = (page: number) => api<{ data: any[]; total: number }>('/products', { query: { page, limit: 200, q: q || undefined, lowStock: filter === 'lowStock' ? 'true' : undefined } });
      const first = await fetchPage(1);
      const pageCount = Math.ceil(first.total / 200);
      const pages: number[] = [];
      for (let page = 2; page <= pageCount; page += 1) pages.push(page);
      const rest: any[][] = [];
      for (let i = 0; i < pages.length; i += 8) {
        const batch = await Promise.all(pages.slice(i, i + 8).map(fetchPage));
        rest.push(...batch.map((r) => r.data));
      }
      const matches = [...first.data, ...rest.flat()].filter((r) => !filter || filter === 'lowStock'
        || (filter === 'noBarcode' && r.type === 'stock' && !r.barcodes?.length)
        || (filter === 'noPrice' && !r.prices?.retail)
        || (filter === 'weighedNoPlu' && r.soldByWeight && !r.plu)
        || (filter === 'belowCost' && r.costCents > 0 && r.prices?.retail > 0 && r.costCents > r.prices.retail));
      const ids = matches.map((r) => r._id as string);
      setSelected((current) => [...new Set([...current, ...ids])]);
      toast.success(`Selected ${ids.length} matching products`);
    } catch (e) { toast.error(e); }
    finally { setSelectingAll(false); }
  };
  const tiles: [string, string, string?][] = [['active', 'Active products'], ['noBarcode', 'No barcode', 'amber'], ['noPrice', 'No price', 'red'], ['belowCost', 'Price below cost', 'red'], ['weighedNoPlu', 'Weighed, no PLU', 'amber'], ['lowStock', 'Low stock', 'amber']];
  return (
    <div>
      <PageHeader title="Products" actions={<>
        <Button variant="secondary" onClick={() => download('/products-export.csv', 'products.csv')}><Icon name="download" className="h-4 w-4" />Export</Button>
        {can('products.manage') && <Button variant="secondary" onClick={() => nav('/products/import')}><Icon name="upload" className="h-4 w-4" />Import products</Button>}
        {can('products.manage') && <Button onClick={() => nav('/products/new')}><Icon name="plus" className="h-4 w-4" />New product</Button>}
      </>} />
      <div className="mb-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6" data-testid="product-stats">
        {tiles.map(([k, label, tone]) => {
          const n = stats.data?.[k] ?? 0;
          const on = filter === k;
          return (
            <button key={k} type="button" onClick={() => setFilter(on || k === 'active' ? null : k)} aria-pressed={on}
              className={`card p-3 text-left transition hover:border-brand-400 ${on ? 'ring-2 ring-brand-500' : ''}`}>
              <div className="text-xs text-ink-500">{label}</div>
              <div className={`text-xl font-semibold ${n && tone === 'red' ? 'text-red-600' : n && tone === 'amber' ? 'text-amber-600' : ''}`}>{n}</div>
            </button>
          );
        })}
      </div>
      {can('products.manage') && selected.length > 0 && <BulkBar ids={selected} onDone={() => { setSelected([]); list.refetch(); stats.refetch(); }} />}
      <div className="card">
        <div className="border-b border-ink-100 p-3 dark:border-ink-800"><Input className="max-w-sm" placeholder="Search name, SKU, barcode or department" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} />{can('products.manage') && shown.length > 0 && <><Button size="sm" variant="ghost" className="ml-2" onClick={() => { const all = shown.every((r) => selected.includes(r._id)); shown.forEach((r) => toggle(r._id, !all)); }}>{shown.every((r) => selected.includes(r._id)) ? 'Clear page' : 'Select this page'}</Button><Button size="sm" variant="ghost" disabled={selectingAll} className="ml-1" onClick={selectAllMatching}>{selectingAll ? 'Selecting…' : 'Select all matching'}</Button></>}{filter && filter !== 'lowStock' && <span className="ml-3 text-xs text-ink-500">Filter applies to this page of results</span>}</div>
        <DataTable rows={shown} loading={list.isLoading} error={list.error} page={page} total={list.data?.total} limit={25} onPage={setPage} onRowClick={(r: any) => setActionProduct(r)} empty="No products yet"
          columns={[
            ...(can('products.manage') ? [{ key: 'sel', header: '', render: (r: any) => <input type="checkbox" aria-label={`Select ${r.sku}`} checked={selected.includes(r._id)} onClick={(e) => e.stopPropagation()} onChange={(e) => toggle(r._id, e.target.checked)} /> }] : []),
            { key: 'name', header: 'Product', render: (r: any) => <div><div className="font-medium">{r.name}</div><div className="text-xs text-ink-500">{r.attributes?.author ? `${r.attributes.author} · ` : ''}{r.sku}{r.barcodes?.[0] ? ` · ${r.barcodes[0].code}` : ''}</div></div> },
            { key: 'type', header: 'Type', render: (r: any) => (r.type === 'stock' ? (r.trackSerials ? <Badge tone="blue">serialised</Badge> : r.trackBatches ? <Badge tone="blue">batches</Badge> : 'stock') : r.type) },
            { key: 'price', header: 'Retail', className: 'num', render: (r: any) => money(r.prices?.retail) },
            ...(can('products.cost') ? [{ key: 'cost', header: 'Cost', className: 'num', render: (r: any) => money(r.costCents) }] : []),
            { key: 'stock', header: 'In stock', className: 'num', render: (r: any) => (r.trackStock ? <span className={r.stock.qty <= r.reorderLevel ? 'font-medium text-red-600' : ''}>{qty(r.stock.qty)} {r.baseUnit}</span> : '—') },
            { key: 'status', header: '', render: (r: any) => (!r.active ? <Badge>archived</Badge> : null) },
          ]} />
      </div>
      {actionProduct && <ProductActionsModal key={actionProduct._id} product={actionProduct} onClose={() => setActionProduct(null)} onEdit={() => nav(`/products/${actionProduct._id}`)} onSaved={() => {
        setActionProduct(null);
        void qc.invalidateQueries({ queryKey: ['products'] });
        void qc.invalidateQueries({ queryKey: ['catalog-stats'] });
        void qc.invalidateQueries({ queryKey: ['levels'] });
        void qc.invalidateQueries({ queryKey: ['product', actionProduct._id] });
      }} />}
    </div>
  );
}

function ProductActionsModal({ product, onClose, onEdit, onSaved }: { product: any; onClose: () => void; onEdit: () => void; onSaved: () => void }) {
  const { can, has } = useAuth();
  const toast = useToast();
  const cats = useQuery({ queryKey: ['categories'], queryFn: () => api<{ data: any[] }>('/categories').then((r) => r.data), enabled: can('products.manage') });
  const locs = useLocations();
  const detail = useQuery({ queryKey: ['product', product._id], queryFn: () => api<{ data: any }>(`/products/${product._id}`).then((r) => r.data), enabled: can('inventory.adjust') && product.type === 'stock' && Boolean(product.trackStock) });
  const canChangePrices = can('prices.manage');
  const canChangeCost = can('products.cost');
  const [editingPrices, setEditingPrices] = useState(false);
  const [categoryId, setCategoryId] = useState(String(product.categoryId ?? ''));
  const [warehouseId, setWarehouseId] = useState('');
  const [targetQty, setTargetQty] = useState('');
  const [batchNo, setBatchNo] = useState('');
  const [serialText, setSerialText] = useState('');
  const [costCents, setCostCents] = useState<number | null>(product.costCents ?? 0);
  const [retail, setRetail] = useState<number | null>(product.prices?.retail ?? null);
  const [wholesale, setWholesale] = useState<number | null>(product.prices?.wholesale ?? null);
  const [busy, setBusy] = useState(false);
  const warehouses = locs.data?.warehouses ?? [];
  const selectedWarehouseId = warehouseId || warehouses.find((w) => w.isDefault)?._id || warehouses[0]?._id || '';
  const selectedLevel = detail.data?.levels?.find((level: any) => String(level.warehouseId) === selectedWarehouseId);
  const currentQty = Number(selectedLevel?.qty ?? 0);
  useEffect(() => { setTargetQty(String(currentQty)); }, [currentQty, selectedWarehouseId]);
  const originalCost = product.costCents ?? 0;
  const originalRetail = product.prices?.retail ?? null;
  const originalWholesale = product.prices?.wholesale ?? null;
  const costChanged = canChangeCost && costCents != null && costCents !== originalCost;
  const retailChanged = canChangePrices && retail !== originalRetail;
  const wholesaleChanged = canChangePrices && wholesale !== originalWholesale;
  const saveCategory = async () => {
    setBusy(true);
    try {
      await api('/catalog/bulk', { body: { action: 'set-category', productIds: [product._id], categoryId: categoryId || null } });
      toast.success('Product category updated');
      onSaved();
    } catch (e) { toast.error(e); }
    finally { setBusy(false); }
  };
  const saveFiscal = async (sendToFiscal: boolean) => {
    setBusy(true);
    try {
      await api('/catalog/bulk', { body: { action: 'set-fiscal', productIds: [product._id], sendToFiscal } });
      toast.success(sendToFiscal ? 'Product included in KRA fiscal requests' : 'Product excluded from KRA fiscal requests');
      onSaved();
    } catch (e) { toast.error(e); }
    finally { setBusy(false); }
  };
  const delta = Number(targetQty) - currentQty;
  const serials = serialText.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  const validTarget = Number.isFinite(Number(targetQty)) && Number(targetQty) >= 0 && (product.allowFractional || Number.isInteger(Number(targetQty)));
  const validSerials = !product.trackSerials || serials.length === Math.abs(delta);
  const saveStock = async () => {
    if (!validTarget || !validSerials || !selectedWarehouseId || !Number.isFinite(delta) || delta === 0) return;
    setBusy(true);
    try {
      const result = await api<{ remoteQueued?: boolean }>('/inventory/adjustments', { body: { warehouseId: selectedWarehouseId, reason: 'correction', notes: `Product quick adjustment: set ${product.name} to ${targetQty} ${product.baseUnit}`, approveNow: can('inventory.adjust.approve'), lines: [{ productId: product._id, qty: delta, ...(batchNo ? { batchNo } : {}), ...(serials.length ? { serials } : {}) }] }, idempotencyKey: newRequestId() });
      toast.success(!can('inventory.adjust.approve') ? 'Stock adjustment sent for approval' : result.remoteQueued ? 'Approved stock change queued for the branch server' : 'Stock quantity updated');
      onSaved();
    } catch (e) { toast.error(e); }
    finally { setBusy(false); }
  };
  const fiscalEnabled = !(product.fiscal?.doNotSend || product.etims?.doNotSend);
  const savePrices = async () => {
    const body: { costCents?: number; prices?: { retail?: number | null; wholesale?: number | null } } = {};
    if (costChanged && costCents != null) body.costCents = costCents;
    const prices: { retail?: number | null; wholesale?: number | null } = {};
    if (retailChanged) prices.retail = retail;
    if (wholesaleChanged) prices.wholesale = wholesale;
    if (Object.keys(prices).length) body.prices = prices;
    if (!Object.keys(body).length) return;
    setBusy(true);
    try {
      await api(`/products/${product._id}/prices`, { method: 'PATCH', body });
      toast.success('Product prices updated');
      onSaved();
    } catch (e) { toast.error(e); }
    finally { setBusy(false); }
  };
  return <Modal open onClose={onClose} title={editingPrices ? `Update prices · ${product.name}` : product.name} subtitle={editingPrices ? 'Change only the prices you need. Wholesale is optional.' : `${product.sku}${product.baseUnit ? ` · sold by ${product.baseUnit}` : ''}`} size="md"
    footer={editingPrices ? <><Button variant="secondary" onClick={() => setEditingPrices(false)}>Back</Button><Button disabled={busy || !(costChanged || retailChanged || wholesaleChanged)} loading={busy} onClick={() => void savePrices()}>Save prices</Button></> : <><Button variant="secondary" onClick={onClose}>Close</Button>{(canChangePrices || canChangeCost) && <Button variant="secondary" onClick={() => setEditingPrices(true)}>Update price</Button>}<Button onClick={onEdit}>Open product</Button></>}>
    {!editingPrices ? <div className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-3">
        <div className="rounded border border-ink-100 p-3"><div className="text-xs text-ink-500">Selling price</div><strong>{money(originalRetail)}</strong></div>
        {canChangeCost && <div className="rounded border border-ink-100 p-3"><div className="text-xs text-ink-500">Buying price</div><strong>{money(originalCost)}</strong></div>}
        {canChangePrices && <div className="rounded border border-ink-100 p-3"><div className="text-xs text-ink-500">Wholesale price</div><strong>{originalWholesale == null ? 'Not set' : money(originalWholesale)}</strong></div>}
      </div>
      {can('products.manage') && <div className="grid gap-2 rounded border border-ink-100 p-3 sm:grid-cols-[1fr_auto] sm:items-end dark:border-ink-800">
        <Field label="Category"><Select value={categoryId} onChange={(e) => setCategoryId(e.target.value)} placeholder="No category" options={(cats.data ?? []).map((c) => ({ value: c._id, label: c.name }))} /></Field>
        <Button size="sm" variant="secondary" disabled={busy || categoryId === String(product.categoryId ?? '') || cats.isLoading} loading={busy && categoryId !== String(product.categoryId ?? '')} onClick={() => void saveCategory()}>Change category</Button>
      </div>}
      {has('etims') && can('products.manage') && <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-ink-100 p-3 dark:border-ink-800">
        <div><div className="text-sm font-semibold">KRA fiscal requests</div><p className="text-xs text-ink-500">Included products are registered when possible and their sale lines are sent to KRA.</p></div>
        <Checkbox label="Send this product to KRA fiscal systems" checked={fiscalEnabled} disabled={busy} onChange={(value) => { void saveFiscal(value); }} />
      </div>}
      {can('inventory.adjust') && product.type === 'stock' && product.trackStock && <div className="space-y-2 rounded border border-ink-100 p-3 dark:border-ink-800">
        <div><div className="text-sm font-semibold">Change stock quantity</div><p className="text-xs text-ink-500">Records an auditable correction at one warehouse. Adjustments may need approval.</p></div>
        {locs.isLoading || detail.isLoading ? <Loading /> : locs.error || detail.error ? <ErrorBox error={locs.error ?? detail.error} /> : warehouses.length ? <div className="grid gap-2 sm:grid-cols-3">
          <Field label="Warehouse"><Select value={selectedWarehouseId} onChange={(e) => setWarehouseId(e.target.value)} options={warehouses.map((w) => ({ value: w._id, label: w.name }))} /></Field>
          <Field label={`Current (${product.baseUnit})`}><Input value={String(currentQty)} readOnly /></Field>
          <Field label={`New quantity (${product.baseUnit})`}><Input type="number" min={0} step={product.allowFractional ? 'any' : '1'} value={targetQty} onChange={(e) => setTargetQty(e.target.value)} /></Field>
          {product.trackBatches && <Field label="Batch for added stock (optional)"><Input value={batchNo} onChange={(e) => setBatchNo(e.target.value)} /></Field>}
          {product.trackSerials && <Field label="Serial numbers" hint={`Enter ${Math.abs(delta)} serial number(s) to add or remove, separated by spaces or commas.`} className="sm:col-span-2"><Input value={serialText} onChange={(e) => setSerialText(e.target.value)} /></Field>}
        </div> : <p className="text-xs text-amber-700">No warehouse is available for this account.</p>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-ink-500">{Number.isFinite(delta) ? `Adjustment: ${delta > 0 ? '+' : ''}${delta} ${product.baseUnit}` : ''}</span>
          {warehouses.length > 0 && <Button size="sm" variant="secondary" disabled={busy || locs.isLoading || detail.isLoading || Boolean(locs.error || detail.error) || !validTarget || delta === 0 || !validSerials} loading={busy && Number.isFinite(delta) && delta !== 0} onClick={() => void saveStock()}>Save stock quantity</Button>}
        </div>
      </div>}
      <p className="text-xs text-ink-500">Price changes are recorded in the audit log.</p>
    </div> : <div className="space-y-3">
      {canChangeCost && <Field label="Buying price (KES)" hint={`Current: ${money(originalCost)}`}><MoneyInput value={costCents} onChange={setCostCents} aria-label="Buying price" /></Field>}
      {canChangePrices && <Field label="Selling price (KES)" hint={`Current: ${money(originalRetail)}. Leave unchanged if this price is correct.`}><MoneyInput value={retail} onChange={setRetail} aria-label="Selling price" /></Field>}
      {canChangePrices && <Field label="Wholesale price (KES, optional)" hint={originalWholesale == null ? 'Not set. Leave blank to keep it unset.' : `Current: ${money(originalWholesale)}. Clear it to remove wholesale pricing.`}><MoneyInput value={wholesale} onChange={setWholesale} aria-label="Wholesale price" /></Field>}
      <p className="text-xs text-ink-500">Only changed fields are saved. Updating wholesale is optional; buying and selling prices can be changed independently.</p>
    </div>}
  </Modal>;
}

/** Bulk actions on the selected products. Price changes show a preview before anything is saved. */
function BulkBar({ ids, onDone }: { ids: string[]; onDone: () => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const { can, has } = useAuth();
  const cats = useQuery({ queryKey: ['categories'], queryFn: () => api<{ data: any[] }>('/categories').then((r) => r.data) });
  const [pct, setPct] = useState('');
  const [itemClsCd, setItemClsCd] = useState('');
  const [timsHsChoice, setTimsHsChoice] = useState<TremolHsCodeChoice | null | undefined>();
  const [preview, setPreview] = useState<any[] | null>(null);
  const run = async (body: Record<string, unknown>, label?: string) => {
    try {
      const results: any[] = [];
      for (let i = 0; i < ids.length; i += 500) {
        const r = await api<{ data: any[] }>('/catalog/bulk', { body: { productIds: ids.slice(i, i + 500), ...body } });
        results.push(...r.data);
      }
      if (body.action === 'update-prices' && body.dryRun !== false) { setPreview(results); return; }
      const done = results.filter((x) => !String(x.result).startsWith('skipped')).length;
      const kept = results.length - done;
      toast.success(`${label ?? 'Done'}: ${done} of ${results.length}${body.action === 'delete' && kept ? ` deleted; ${kept} were already gone` : ''}`);
      setPreview(null);
      onDone();
    } catch (e) { toast.error(e); }
  };
  const priceBody = { action: 'update-prices', mode: 'percent', value: Math.round(Number(pct) * 100), roundTo: 100 };
  return (
    <div className="card mb-3 p-3" data-testid="bulk-bar">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <b>{ids.length} selected</b>
        <Button size="sm" variant="secondary" onClick={() => run({ action: 'generate-barcodes' }, 'In-store barcodes added')}>Generate barcodes</Button>
        <Button size="sm" variant="secondary" onClick={() => run({ action: 'assign-plus' }, 'PLUs assigned')}>Assign PLUs</Button>
        <Select className="w-44" aria-label="Move to category" value="" onChange={(e) => e.target.value && run({ action: 'set-category', categoryId: e.target.value === '-' ? null : e.target.value }, 'Category set')} placeholder="Move to category…" options={[{ value: '-', label: 'No category' }, ...(cats.data ?? []).map((c) => ({ value: c._id, label: c.name }))]} />
        <Button size="sm" variant="danger" onClick={async () => {
          if (await confirm({ title: `Permanently delete ${ids.length} products?`, message: 'This removes the products and their current stock records. Completed sales and audit history keep their original details.', confirmLabel: 'Delete permanently', danger: true })) await run({ action: 'delete' }, 'Permanently deleted');
        }}>Delete products</Button>
        <Button size="sm" variant="secondary" onClick={() => download('/products-export.csv', 'products.csv')}>Export</Button>
        {can('prices.manage') && <>
          <Input className="w-24" aria-label="Price change %" placeholder="+/- %" value={pct} onChange={(e) => setPct(e.target.value)} />
          <Button size="sm" variant="secondary" disabled={!pct || Number.isNaN(Number(pct))} onClick={() => run(priceBody)}>Preview prices</Button>
        </>}
      </div>
      {has('etims') && <div className="mt-3 flex flex-col gap-2 border-t border-ink-100 pt-3 dark:border-ink-800 sm:flex-row sm:items-end">
        <div className="w-full max-w-xl flex-1"><EtimsItemClassPicker value={itemClsCd} onChange={setItemClsCd} /></div>
        <Button size="sm" variant="secondary" disabled={!itemClsCd} onClick={() => run({ action: 'set-etims-class', itemClsCd }, 'Classification assigned')}>
          Apply to {ids.length} selected
        </Button>
      </div>}
      {has('etims') && <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-ink-100 pt-3 dark:border-ink-800">
        <span className="mr-1 text-xs text-ink-500">KRA fiscal requests</span>
        <Button size="sm" variant="secondary" onClick={() => run({ action: 'set-fiscal', sendToFiscal: true }, 'Selected products included in KRA fiscal requests')}>Send selected to KRA</Button>
        <Button size="sm" variant="secondary" onClick={() => run({ action: 'set-fiscal', sendToFiscal: false }, 'Selected products excluded from KRA fiscal requests')}>Exclude selected from KRA</Button>
      </div>}
      <div className="mt-3 flex flex-wrap items-end gap-2 border-t border-ink-100 pt-3 dark:border-ink-800">
        <div className="min-w-64 flex-1"><TremolHsCodePicker value={timsHsChoice?.code} onChange={setTimsHsChoice} /></div>
        <Button size="sm" variant="secondary" disabled={timsHsChoice === undefined} onClick={() => run({ action: 'set-tims-hs', hsCode: timsHsChoice?.code ?? '', hsName: timsHsChoice?.name ?? '' }, timsHsChoice?.code ? `HS code and ${timsHsChoice.vatRate}% VAT assigned` : 'NO HS CODE assigned to selected products')}>Apply HS code and VAT to {ids.length}</Button>
      </div>
      {preview && (
        <div className="mt-3">
          <table className="w-full text-sm" data-testid="price-preview"><tbody>
            {preview.map((x) => <tr key={x.productId} className="border-t border-ink-100 dark:border-ink-800"><td className="py-1">{x.name}</td><td className="num">{x.before ? money(x.before) : '—'}</td><td className="num">{x.after ? money(x.after) : '—'}</td><td className={x.result.startsWith('skipped') ? 'text-amber-700' : ''}>{x.result}</td></tr>)}
          </tbody></table>
          <div className="mt-2 flex gap-2"><Button size="sm" onClick={() => run({ ...priceBody, dryRun: false }, 'Prices changed')}>Apply these prices</Button><Button size="sm" variant="secondary" onClick={() => setPreview(null)}>Cancel</Button></div>
        </div>
      )}
    </div>
  );
}

type ProductForm = Record<string, any>;

const emptyProduct = (baseUnit = 'pc'): ProductForm => ({
  name: '', sku: '', type: 'stock', categoryId: '', description: '', baseUnit, units: [], barcodes: [], costCents: 0, prices: { retail: null, wholesale: null, contractor: null }, priceTiers: [],
  minOrderQty: 0, taxRateBp: null, trackStock: true, trackBatches: false, trackSerials: false, allowFractional: false, reorderLevel: 0, reorderQty: 0, attributes: {},
  warrantyMonths: 0, requiresPrescription: false, ageRestricted: false, minAge: 18, soldByWeight: false, plu: '', active: true, minPriceCents: null, branchPrices: [], maxStock: 0, binLocation: '',
});

export function ProductEditPage() {
  const { id } = useParams();
  const isNew = !id || id === 'new';
  const nav = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const { me, can } = useAuth();
  const caps = me!.capabilities;
  const has = (f: ProductField) => caps.productFields.includes(f);
  const locs = useLocations();
  const cats = useQuery({ queryKey: ['categories'], queryFn: () => api<{ data: any[] }>('/categories').then((r) => r.data) });
  const brands = useQuery({ queryKey: ['brands'], queryFn: () => api<{ data: any[] }>('/brands').then((r) => r.data) });
  // Units from Inventory > Units, plus the standard ones.
  const unitList = useQuery({ queryKey: ['units'], queryFn: () => api<{ data: any[] }>('/units').then((r) => r.data) });
  const unitOptions = [...new Map([...STANDARD_UNITS.map((u) => [u.code, `${u.name} (${u.code})`] as const), ...(unitList.data ?? []).filter((u) => u.active !== false && !u.unlisted).map((u) => [u.code, `${u.name} (${u.code})`] as const)]).entries()].map(([value, label]) => ({ value, label }));
  const existing = useQuery({ queryKey: ['product', id], queryFn: () => api<{ data: any }>(`/products/${id}`).then((r) => r.data), enabled: !isNew });
  const [p, setP] = useState<ProductForm>(emptyProduct(caps.units[0]));
  const [opening, setOpening] = useState<{ qty: string; costCents: number | null; batchNo: string; expiryDate: string; serials: string }>({ qty: '', costCents: null, batchNo: '', expiryDate: '', serials: '' });
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (existing.data) setP({ ...emptyProduct(), ...existing.data, categoryId: existing.data.categoryId ?? '', plu: existing.data.plu ?? '' });
  }, [existing.data]);

  if (!isNew && existing.isLoading) return <Loading />;
  const set = (k: string, v: any) => setP((x) => ({ ...x, [k]: v }));
  const setAttr = (k: string, v: any) => setP((x) => ({ ...x, attributes: { ...x.attributes, [k]: v } }));
  const units = p.units.filter((u: any) => u.code !== p.baseUnit);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const body: ProductForm = { ...p, categoryId: p.categoryId || null, brandId: p.brandId || null, supplierId: p.supplierId || null, binLocation: p.binLocation || undefined, plu: p.plu || null, prices: Object.fromEntries(Object.entries(p.prices).filter(([, v]) => v !== null && v !== undefined)) };
      for (const k of ['_id', 'tenantId', 'createdAt', 'updatedAt', '__v', 'levels', 'variants', 'stock', 'parentId', 'pendingStock'] as const) delete body[k];
      if (isNew && opening.qty && Number(opening.qty) > 0) {
        const wh = locs.data?.warehouses.find((w) => w.isDefault) ?? locs.data?.warehouses[0];
        body.openingStock = [{ warehouseId: wh?._id, qty: Number(opening.qty), unitCostCents: opening.costCents ?? p.costCents, batchNo: opening.batchNo || undefined, expiryDate: opening.expiryDate || undefined, serials: opening.serials ? opening.serials.split(/[,\s]+/).filter(Boolean) : undefined }];
      }
      const r = isNew ? await api<{ data: any; pendingStock?: number }>('/products', { body }) : await api<{ data: any }>(`/products/${id}`, { method: 'PUT', body });
      toast.success('Product saved');
      if ((r as { pendingStock?: number }).pendingStock) toast.info('Opening stock was sent to the branch server: it shows once that branch syncs.');
      qc.invalidateQueries({ queryKey: ['products'] });
      nav(`/products/${r.data._id}`, { replace: true });
    } catch (e) { setError(e); } finally { setBusy(false); }
  };

  const editable = can('products.manage');
  return (
    <div className="max-w-5xl">
      <PageHeader title={isNew ? 'New product' : p.name} subtitle={!isNew ? p.sku : undefined} actions={editable && <><Button variant="secondary" onClick={() => nav('/products')}>Cancel</Button><Button loading={busy} onClick={save}>Save</Button></>} />
      <ErrorBox error={error} />
      <div className="mt-3 grid gap-4 lg:grid-cols-3">
        <Card title="Details" className="lg:col-span-2">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Name" className="sm:col-span-2"><Input value={p.name} onChange={(e) => set('name', e.target.value)} /></Field>
            <Field label="SKU / code"><Input value={p.sku} onChange={(e) => set('sku', e.target.value)} /></Field>
            <Field label="Category"><Select value={p.categoryId} onChange={(e) => set('categoryId', e.target.value)} placeholder="None" options={(cats.data ?? []).map((c) => ({ value: c._id, label: c.name }))} /></Field>
            <Field label="Brand"><Select value={p.brandId ?? ''} onChange={(e) => set('brandId', e.target.value)} placeholder="None" options={(brands.data ?? []).map((b) => ({ value: b._id, label: b.name }))} /></Field>
            <Field label="Type"><Select value={p.type} onChange={(e) => set('type', e.target.value)} options={[{ value: 'stock', label: 'Stocked item' }, { value: 'service', label: 'Service' }, { value: 'non_stock', label: 'Non-stock item' }]} /></Field>
            <Field label="Base unit (stock is counted in this unit)"><Select value={p.baseUnit} onChange={(e) => set('baseUnit', e.target.value)} options={unitOptions.some((u) => u.value === p.baseUnit) ? unitOptions : [{ value: p.baseUnit, label: p.baseUnit }, ...unitOptions]} /></Field>
            {ATTRIBUTE_FIELDS.filter(has).map((f) => (
              <Field key={f} label={FIELD_LABELS[f]!} hint={FIELD_HINTS[f]}>
                {FIELD_OPTIONS[f] ? (
                  <Select value={p.attributes?.[f] ?? ''} onChange={(e) => setAttr(f, e.target.value)} placeholder="Not set" options={FIELD_OPTIONS[f]!.map((o) => ({ value: o, label: o }))} />
                ) : (
                  <Input value={p.attributes?.[f] ?? ''} onChange={(e) => setAttr(f, e.target.value)} />
                )}
              </Field>
            ))}
            <Field label="Description" className="sm:col-span-2"><Input value={p.description ?? ''} onChange={(e) => set('description', e.target.value)} /></Field>
          </div>
        </Card>
        <Card title="Stock control">
          <div className="space-y-3">
            <Checkbox label="Track stock" checked={p.trackStock} onChange={(v) => set('trackStock', v)} />
            {caps.modules.includes('fractionalQuantities') && <Checkbox label="Allow fractional quantities (e.g. 2.5 m)" checked={p.allowFractional} onChange={(v) => set('allowFractional', v)} />}
            {caps.modules.includes('batchExpiry') && <Checkbox label="Track batches & expiry dates" checked={p.trackBatches} onChange={(v) => set('trackBatches', v)} />}
            {caps.modules.includes('serialNumbers') && <Checkbox label="Track serial numbers / IMEI" checked={p.trackSerials} onChange={(v) => set('trackSerials', v)} />}
            {has('warrantyMonths') && <Field label="Warranty (months)"><Input type="number" min={0} value={p.warrantyMonths} onChange={(e) => set('warrantyMonths', Number(e.target.value))} /></Field>}
            {has('requiresPrescription') && <Checkbox label="Prescription only (POM)" checked={p.requiresPrescription} onChange={(v) => set('requiresPrescription', v)} />}
            {has('ageRestricted') && <><Checkbox label="Age restricted" checked={p.ageRestricted} onChange={(v) => set('ageRestricted', v)} />{p.ageRestricted && <Field label="Minimum age"><Input type="number" value={p.minAge} onChange={(e) => set('minAge', Number(e.target.value))} /></Field>}</>}
            {has('plu') && <Field label="Scale PLU code" hint="Used for variable-weight barcodes"><Input value={p.plu} onChange={(e) => set('plu', e.target.value)} /></Field>}
            <Field label="Shelf / bin location"><Input value={p.binLocation ?? ''} onChange={(e) => set('binLocation', e.target.value)} /></Field>
            <Field label="Maximum stock" hint="0 = no limit"><Input type="number" min={0} value={p.maxStock ?? 0} onChange={(e) => set('maxStock', Number(e.target.value))} /></Field>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Reorder level"><Input type="number" min={0} value={p.reorderLevel} onChange={(e) => set('reorderLevel', Number(e.target.value))} /></Field>
              <Field label="Reorder qty"><Input type="number" min={0} value={p.reorderQty} onChange={(e) => set('reorderQty', Number(e.target.value))} /></Field>
            </div>
            {caps.modules.includes('bulkDiscounts') && <Field label="Minimum order (base units)"><Input type="number" min={0} value={p.minOrderQty} onChange={(e) => set('minOrderQty', Number(e.target.value))} /></Field>}
          </div>
        </Card>
        {caps.modules.includes('etims') && (
          <Card title="KRA eTIMS">
            <div className="space-y-3">
              <Checkbox label="Send this product to KRA fiscal systems" checked={!(p.fiscal?.doNotSend || p.etims?.doNotSend)}
                onChange={(v) => { set('fiscal', { ...p.fiscal, doNotSend: !v }); set('etims', { ...p.etims, doNotSend: !v }); }} />
              {(p.fiscal?.doNotSend || p.etims?.doNotSend) ? (
                <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-700 dark:bg-amber-900/30 dark:text-amber-300">
                  This product stays on the customer sale and is omitted from fiscal requests. Checkout continues normally.
                </p>
              ) : (
                <>
                  <EtimsItemClassPicker value={p.etims?.itemClsCd ?? ''} onChange={(code) => set('etims', { ...p.etims, itemClsCd: code })}
                    digitaxValue={p.etims?.digitaxItemClassCode ?? ''} onDigitaxChange={(code) => set('etims', { ...p.etims, digitaxItemClassCode: code })} />
                  <Field label="Tax type" hint="Leave as automatic to follow the VAT rate">
                    <Select value={p.etims?.taxTyCd ?? ''} onChange={(e) => set('etims', { ...p.etims, taxTyCd: e.target.value })} placeholder="Automatic (from VAT rate)"
                      options={[{ value: 'B', label: 'B: VAT 16%' }, { value: 'E', label: 'E: VAT 8%' }, { value: 'C', label: 'C: zero-rated' }, { value: 'A', label: 'A: exempt' }, { value: 'D', label: 'D: non-VAT' }]} />
                  </Field>
                  <Field label="DigiTax item type" hint="Raw material, finished product, or service without stock.">
                    <Select value={p.etims?.itemTyCd ?? (p.type === 'service' ? '3' : '2')} onChange={(e) => set('etims', { ...p.etims, itemTyCd: e.target.value })} options={[{ value: '1', label: 'Raw material' }, { value: '2', label: 'Finished product' }, { value: '3', label: 'Service (no stock)' }]} />
                  </Field>
                  <div className="grid grid-cols-2 gap-2">
                    <Field label="Package unit"><Select value={p.etims?.pkgUnitCd ?? 'NT'} onChange={(e) => set('etims', { ...p.etims, pkgUnitCd: e.target.value })} options={[{ value: 'NT', label: 'NT - net/other' }, { value: 'PA', label: 'PA - packet' }, { value: 'CT', label: 'CT - carton' }, { value: 'BG', label: 'BG - bag' }, { value: 'BX', label: 'BX - box' }, { value: 'CA', label: 'CA - can' }, { value: 'BL', label: 'BL - bale' }]} /></Field>
                    <Field label="Quantity unit"><Select value={p.etims?.qtyUnitCd ?? ''} onChange={(e) => set('etims', { ...p.etims, qtyUnitCd: e.target.value })} placeholder={`Automatic (${p.baseUnit})`} options={[{ value: 'U', label: 'U - pieces' }, { value: 'KG', label: 'KG - kilogram' }, { value: 'GRM', label: 'GRM - gram' }, { value: 'LTR', label: 'LTR - litre' }, { value: 'MLT', label: 'MLT - millilitre' }, { value: 'MTR', label: 'MTR - metre' }, { value: 'PA', label: 'PA - packet' }, { value: 'CT', label: 'CT - carton' }, { value: 'BX', label: 'BX - box' }, { value: 'DZ', label: 'DZ - dozen' }]} /></Field>
                  </div>
                  <Field label="Origin country code" hint="Two-letter country code, for example KE."><Input maxLength={2} value={p.etims?.originNationCd ?? 'KE'} onChange={(e) => set('etims', { ...p.etims, originNationCd: e.target.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2) })} /></Field>
                  {(p.etims?.digitaxItems ?? []).length > 0 && <div className="space-y-1 text-xs text-ink-500">{(p.etims?.digitaxItems ?? []).map((m: any) => <div key={m.configId}>{m.itemId || m.barcode || 'Unlinked'}: {m.status}{m.etimsItemCode ? ` / KRA item ${m.etimsItemCode}` : ''}</div>)}</div>}
                  {p.etims?.itemCd && <div className="text-xs text-ink-500">Item code {p.etims.itemCd}{p.etims.registeredAt ? ' ? registered with KRA' : ' ? not registered yet'}</div>}
                  {p.etims?.error && <div className="text-xs text-red-600">{p.etims.error}</div>}
                </>
              )}
            </div>
          </Card>
        )}
        <Card title="Tremol G03 / TIMS item details">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="0% tax treatment" hint="Only used for 0% products; 16% and 8% follow the product VAT rate.">
              <Select value={p.tims?.taxCode ?? ''} onChange={(e) => set('tims', { ...p.tims, taxCode: e.target.value || undefined })} placeholder="Choose only for 0% products"
                options={[{ value: 'C', label: 'Zero-rated' }, { value: 'E', label: 'Exempt' }, { value: 'D', label: 'Other / non-VAT' }]} />
            </Field>
            <Field label="G03 HS description" hint="Optional; 20 characters maximum"><Input maxLength={20} value={p.tims?.hsName ?? ''} onChange={(e) => set('tims', { ...p.tims, hsName: e.target.value })} /></Field>
            <div className="sm:col-span-2"><TremolHsCodePicker value={p.tims?.hsCode} onChange={(choice) => {
              set('tims', choice
                ? { ...p.tims, hsCode: choice.code, hsName: choice.name, taxCode: choice.vatRate === 0 ? (choice.exempt ? 'E' : 'C') : undefined }
                : { ...p.tims, hsCode: '', hsName: '' });
              if (choice) set('taxRateBp', Math.round(choice.vatRate * 100));
            }} /></div>
          </div>
          <p className="mt-2 text-xs text-ink-500">This is independent of the eTIMS settings above. The G03 class comes from the product VAT percentage and its CU-programmed HS entry, not a saved KRA-to-G03 group mapping.</p>
        </Card>
        {caps.modules.includes('onlineStore') && (
          <Card title="Online shop">
            <div className="space-y-3">
              <Checkbox label="Sell on the online shop" checked={Boolean(p.online?.enabled)} onChange={(v) => set('online', { ...p.online, enabled: v })} />
              {p.online?.enabled && <>
                <Checkbox label="Feature on the home page" checked={Boolean(p.online?.featured)} onChange={(v) => set('online', { ...p.online, featured: v })} />
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Was price (shows as a deal)" hint="Leave empty unless it is on offer"><MoneyInput value={p.online?.compareAtCents ?? null} onChange={(v) => set('online', { ...p.online, compareAtCents: v ?? null })} /></Field>
                  <Field label="Badge on the shop" hint="e.g. New, Organic, Bestseller"><Input maxLength={20} value={p.online?.badge ?? ''} onChange={(e) => set('online', { ...p.online, badge: e.target.value })} /></Field>
                </div>
                <Field label="Description for shoppers"><textarea className="input min-h-20" maxLength={2000} value={p.online?.description ?? ''} onChange={(e) => set('online', { ...p.online, description: e.target.value })} /></Field>
                <p className="text-xs text-ink-500">Shown with the retail price, the photos below and the stock of the shop warehouse.</p>
              </>}
            </div>
          </Card>
        )}
        <Card title="Prices" className="lg:col-span-2">
          <div className="grid gap-3 sm:grid-cols-4">
            {can('products.cost') && <Field label="Cost (per base unit)"><MoneyInput value={p.costCents} onChange={(v) => set('costCents', v ?? 0)} /></Field>}
            <Field label="Selling price"><MoneyInput value={p.prices?.retail} onChange={(v) => set('prices', { ...p.prices, retail: v })} /></Field>
            <Field label="Tax rate %" hint="Blank = business default"><Input inputMode="decimal" value={p.taxRateBp === null || p.taxRateBp === undefined ? '' : p.taxRateBp / 100} onChange={(e) => set('taxRateBp', e.target.value === '' ? null : Math.round(Number(e.target.value) * 100))} /></Field>
          </div>
          {can('products.cost') && p.prices?.retail && p.costCents ? <p className="mt-2 text-xs text-ink-500">Margin {Math.round(((p.prices.retail - p.costCents) / p.prices.retail) * 100)}% (before tax)</p> : null}
          <div className="mt-3 grid gap-3 sm:grid-cols-4">
            <Field label="Minimum price" hint="Lower needs a manager at the till"><MoneyInput value={p.minPriceCents} onChange={(v) => set('minPriceCents', v)} /></Field>
            <Field label="Wholesale price"><MoneyInput value={p.prices?.wholesale} onChange={(v) => set('prices', { ...p.prices, wholesale: v })} /></Field>
            <Field label="Wholesale from quantity" hint={`${p.baseUnit} on one line; 0 = never`}><Input type="number" min={0} step="any" value={p.wholesaleMinQty ?? 0} onChange={(e) => set('wholesaleMinQty', Number(e.target.value))} /></Field>
            {(locs.data?.branches.length ?? 0) > 1 && can('prices.manage') && (locs.data!.branches as any[]).map((b) => {
              const cur = (p.branchPrices ?? []).find((x: any) => String(x.branchId) === b._id);
              return (
                <Field key={b._id} label={`${b.name} price`} hint="Blank = same as everywhere">
                  <MoneyInput value={cur?.retail ?? null} onChange={(v) => set('branchPrices', [...(p.branchPrices ?? []).filter((x: any) => String(x.branchId) !== b._id), ...(v !== null ? [{ branchId: b._id, retail: v }] : [])])} />
                </Field>
              );
            })}
          </div>
          {caps.modules.includes('bulkDiscounts') && (
            <div className="mt-4">
              <div className="label">Quantity price tiers (price per base unit)</div>
              {p.priceTiers.map((t: any, i: number) => (
                <div key={i} className="mb-2 flex gap-2">
                  <Input type="number" placeholder="Min qty" value={t.minQty} onChange={(e) => set('priceTiers', p.priceTiers.map((x: any, j: number) => (j === i ? { ...x, minQty: Number(e.target.value) } : x)))} />
                  <MoneyInput value={t.priceCents} onChange={(v) => set('priceTiers', p.priceTiers.map((x: any, j: number) => (j === i ? { ...x, priceCents: v ?? 0 } : x)))} />
                  <Button variant="ghost" onClick={() => set('priceTiers', p.priceTiers.filter((_: any, j: number) => j !== i))}><Icon name="x" className="h-4 w-4" /></Button>
                </div>
              ))}
              <Button size="sm" variant="secondary" onClick={() => set('priceTiers', [...p.priceTiers, { priceList: 'retail', minQty: 10, priceCents: p.prices?.retail ?? 0 }])}>Add tier</Button>
            </div>
          )}
        </Card>
        <Card title="Barcodes">
          {p.barcodes.map((b: any, i: number) => (
            <div key={i} className="mb-2 flex gap-2">
              <Input value={b.code} onChange={(e) => set('barcodes', p.barcodes.map((x: any, j: number) => (j === i ? { ...x, code: e.target.value } : x)))} placeholder="Scan barcode" />
              <Select className="w-28" value={b.unitCode} onChange={(e) => set('barcodes', p.barcodes.map((x: any, j: number) => (j === i ? { ...x, unitCode: e.target.value } : x)))} options={[p.baseUnit, ...units.map((u: any) => u.code)].map((c) => ({ value: c, label: c }))} />
              <Button variant="ghost" onClick={() => set('barcodes', p.barcodes.filter((_: any, j: number) => j !== i))}><Icon name="x" className="h-4 w-4" /></Button>
            </div>
          ))}
          <Button size="sm" variant="secondary" onClick={() => set('barcodes', [...p.barcodes, { code: '', unitCode: p.baseUnit }])}>Add barcode</Button>
        </Card>
        {(caps.modules.includes('unitConversions') || units.length > 0) && (
          <Card title="Selling & purchase units" className="lg:col-span-3">
            <p className="mb-2 text-xs text-ink-500">e.g. Carton = 24 pieces, Bag = 50 kg, Foot = 0.3048 m. Leave unit prices blank to use base price × factor.</p>
            {units.map((u: any, i: number) => {
              const upd = (patch: any) => set('units', [p.units.find((x: any) => x.code === p.baseUnit), ...units.map((x: any, j: number) => (j === i ? { ...x, ...patch } : x))].filter(Boolean));
              return (
                <div key={i} className="mb-2 grid gap-2 sm:grid-cols-6">
                  <Input placeholder="Code" list="afey-units" value={u.code} onChange={(e) => { const known = unitList.data?.find((x) => x.code === e.target.value); upd({ code: e.target.value, ...(known && !u.name ? { name: known.name } : {}) }); }} />
                  <Input placeholder="Name" value={u.name} onChange={(e) => upd({ name: e.target.value })} />
                  <Input placeholder={`Factor (${p.baseUnit})`} type="number" step="any" value={u.factor} onChange={(e) => upd({ factor: Number(e.target.value) })} />
                  <MoneyInput placeholder="Selling price" value={u.prices?.retail} onChange={(v) => upd({ prices: { ...u.prices, retail: v } })} />
                  <Button variant="ghost" onClick={() => set('units', p.units.filter((x: any) => x !== u))}><Icon name="x" className="h-4 w-4" /></Button>
                </div>
              );
            })}
            <datalist id="afey-units">{unitOptions.map((u) => <option key={u.value} value={u.value}>{u.label}</option>)}</datalist>
            <Button size="sm" variant="secondary" onClick={() => set('units', [...(p.units.length ? p.units : [{ code: p.baseUnit, name: p.baseUnit, factor: 1, prices: {} }]), { code: '', name: '', factor: 1, prices: {} }])}>Add unit</Button>
          </Card>
        )}
        {isNew && p.type === 'stock' && (
          <Card title="Opening stock" className="lg:col-span-3">
            <div className="grid gap-3 sm:grid-cols-5">
              <Field label={`Quantity (${p.baseUnit})`}><Input type="number" step="any" value={opening.qty} onChange={(e) => setOpening({ ...opening, qty: e.target.value })} /></Field>
              {can('products.cost') && <Field label="Unit cost"><MoneyInput value={opening.costCents} onChange={(v) => setOpening({ ...opening, costCents: v })} /></Field>}
              {p.trackBatches && <><Field label="Batch no."><Input value={opening.batchNo} onChange={(e) => setOpening({ ...opening, batchNo: e.target.value })} /></Field><Field label="Expiry"><Input type="date" value={opening.expiryDate} onChange={(e) => setOpening({ ...opening, expiryDate: e.target.value })} /></Field></>}
              {p.trackSerials && <Field label="Serial numbers" className="sm:col-span-2"><Input value={opening.serials} onChange={(e) => setOpening({ ...opening, serials: e.target.value })} placeholder="Comma separated" /></Field>}
            </div>
          </Card>
        )}
        {editable && <ImagesCard images={p.images ?? []} onChange={(images) => set('images', images)} />}
        {!isNew && existing.data?.levels && (
          <Card title="Stock by location" className="lg:col-span-3">
            {(existing.data.pendingStock ?? []).map((r: any) => (
              <div key={r._id} className={`mb-2 rounded-lg px-3 py-2 text-sm ${r.status === 'failed' ? 'bg-red-50 text-red-700 dark:bg-red-950/30' : 'bg-amber-50 text-amber-800 dark:bg-amber-950/30'}`} data-testid="pending-stock">
                {r.status === 'failed' ? `The branch could not add ${qty(r.qty)} ${p.baseUnit} to ${locs.data?.warehouses.find((w) => w._id === r.warehouseId)?.name ?? 'its store'}: ${r.error}` : `${qty(r.qty)} ${p.baseUnit} opening stock for ${locs.data?.warehouses.find((w) => w._id === r.warehouseId)?.name ?? 'a branch store'} is waiting for that branch server to sync.`}
              </div>
            ))}
            <ul className="text-sm">{existing.data.levels.map((l: any) => <li key={l._id} className="flex justify-between py-1"><span>{locs.data?.warehouses.find((w) => w._id === l.warehouseId)?.name}</span><span className="tabular-nums">{qty(l.qty)} {p.baseUnit} · reserved {qty(l.reserved)} · in transit {qty(l.inTransit)} · avg cost {money(l.avgCostCents)}</span></li>)}</ul>
          </Card>
        )}
        {!isNew && can('purchasing.read') && <PurchaseHistoryCard productId={p._id ?? id!} unit={p.baseUnit} />}
        {!isNew && can('purchasing.read') && <SupplierPricesCard productId={p._id ?? id!} unit={p.baseUnit} />}
      </div>
    </div>
  );
}

/** Who sells this product: price, lead time and delivery record per supplier, best overall first. */
function SupplierPricesCard({ productId, unit }: { productId: string; unit: string }) {
  const q = useQuery({ queryKey: ['supplier-prices', productId], queryFn: () => api<{ data: { suppliers: any[]; best: string | null; basis: string } }>(`/products/${productId}/supplier-prices`).then((r) => r.data) });
  const rows = q.data?.suppliers ?? [];
  if (!rows.length) return null;
  return (
    <Card title="Supplier prices" className="lg:col-span-3">
      <table className="w-full text-sm" data-testid="supplier-prices">
        <thead><tr className="text-left text-xs text-ink-500"><th className="py-1">Supplier</th><th className="num">Last cost / {unit}</th><th className="num">Range</th><th className="num">Latest quote</th><th className="num">Lead time</th><th className="num">On time</th><th className="num">Complete</th><th className="num">Score</th></tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.supplierId} className="border-t border-ink-100 dark:border-ink-800">
            <td className="py-1.5 font-medium">{r.supplier}{r.supplierId === q.data?.best && <Badge tone="green">best overall</Badge>}{r.main && <Badge tone="blue">main</Badge>}</td>
            <td className="num">{r.lastCostCents !== null ? money(r.lastCostCents) : '—'}</td>
            <td className="num text-xs">{r.minCostCents !== null ? `${money(r.minCostCents)}–${money(r.maxCostCents)}` : '—'}</td>
            <td className="num">{r.quoteCents !== null ? money(r.quoteCents) : '—'}</td>
            <td className="num">{r.leadTimeDays} d</td>
            <td className="num">{r.onTimePct === null ? '—' : `${r.onTimePct}%`}</td>
            <td className="num">{r.fillRatePct === null ? '—' : `${r.fillRatePct}%`}</td>
            <td className="num font-semibold">{r.score ?? '—'}</td>
          </tr>
        ))}</tbody>
      </table>
      <p className="mt-2 text-xs text-ink-500">{q.data?.basis}</p>
    </Card>
  );
}

/** Every delivery of this product: when, from whom, how many and at what buying price. */
function PurchaseHistoryCard({ productId, unit }: { productId: string; unit: string }) {
  const { can } = useAuth();
  const q = useQuery({ queryKey: ['purchase-history', productId], queryFn: () => api<any>('/reports/purchase-history', { query: { productId } }) });
  const d = q.data;
  if (!d?.data?.length) return null;
  const s = d.summary;
  return (
    <Card title="Purchase history" className="lg:col-span-3">
      {can('products.cost') && <p className="mb-2 text-sm text-ink-500">{s.deliveries} deliveries · {qty(s.qty)} {unit} · {money(s.spentCents)} spent · buying price {money(s.lowestCostCents)} to {money(s.highestCostCents)}</p>}
      <table className="min-w-full text-sm">
        <thead><tr><th className="th">Received</th><th className="th">GRN</th><th className="th">Supplier</th><th className="th">Invoice</th><th className="th num">Qty</th>{can('products.cost') && <><th className="th num">Unit cost</th><th className="th num">Total</th></>}</tr></thead>
        <tbody>{d.data.map((r: any, i: number) => (
          <tr key={i}>
            <td className="td">{date(r.receivedAt)}</td><td className="td">{r.number}</td><td className="td">{r.supplier}</td><td className="td">{r.invoiceNo || '—'}</td>
            <td className="td num">{qty(r.qty)} {r.unitCode}</td>
            {can('products.cost') && <><td className="td num">{money(r.unitCostCents)}</td><td className="td num">{money(r.totalCents)}</td></>}
          </tr>
        ))}</tbody>
      </table>
    </Card>
  );
}

/** Product images are uploaded to tenant-scoped storage and fetched with the user's session. */
function ImagesCard({ images, onChange }: { images: string[]; onChange: (v: string[]) => void }) {
  const toast = useToast();
  const [urls, setUrls] = useState<Record<string, string>>({});
  useEffect(() => {
    let alive = true;
    (async () => {
      const next: Record<string, string> = {};
      for (const src of images) {
        try {
          const res = await api<Response>(src.replace(/^\/api\/v1/, ''), { raw: true });
          if (res.ok) next[src] = URL.createObjectURL(await res.blob());
        } catch { /* missing file */ }
      }
      if (alive) setUrls(next);
    })();
    return () => { alive = false; };
  }, [images]);
  const upload = async (file: File) => {
    if (file.size > 3 * 1024 * 1024) return toast.error('Images must be smaller than 3 MB');
    const base64 = await new Promise<string>((resolve) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1]); r.readAsDataURL(file); });
    try {
      const r = await api<{ data: { url: string } }>('/files', { body: { base64 } });
      onChange([...images, r.data.url]);
    } catch (e) { toast.error(e); }
  };
  return (
    <Card title="Images" className="lg:col-span-3">
      <div className="flex flex-wrap gap-3">
        {images.map((src) => (
          <div key={src} className="relative h-24 w-24 overflow-hidden rounded-lg border border-ink-200 dark:border-ink-700">
            {urls[src] ? <img src={urls[src]} alt="" className="h-full w-full object-cover" /> : <div className="p-2 text-xs text-ink-400">loading</div>}
            <button type="button" aria-label="Remove image" className="absolute right-1 top-1 rounded bg-white/80 p-0.5" onClick={() => onChange(images.filter((x) => x !== src))}><Icon name="x" className="h-3.5 w-3.5" /></button>
          </div>
        ))}
        <label className="flex h-24 w-24 cursor-pointer items-center justify-center rounded-lg border border-dashed border-ink-300 text-xs text-ink-500 hover:bg-ink-50 dark:border-ink-700">
          <input type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} />
          Add image
        </label>
      </div>
      <p className="mt-2 text-xs text-ink-500">Save the product to keep image changes.</p>
    </Card>
  );
}
