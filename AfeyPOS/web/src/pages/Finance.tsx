import { useEffect, useRef, useState } from 'react';
import { Navigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, download } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useList, useLocations } from '../lib/hooks';
import { date, dateTime, daysAgoLocal, money, paymentLabel, qty, todayLocal } from '../lib/format';
import { DataTable } from '../components/DataTable';
import { BarChart } from '../components/Chart';
import { Badge, Button, Card, Checkbox, ErrorBox, Field, Input, Loading, Modal, MoneyInput, PageHeader, Select, Stat, StatusBadge, Tabs, useToast } from '../components/ui';
import { ProductPicker } from '../components/ProductPicker';
import { Icon } from '../components/icons';
import { ReportActions } from '../components/ReportActions';
import { AutoChart } from '../components/AutoChart';
import { CustomView, loadCustomView, REPORT_VIEWS } from './reports/ReportViews';

interface SalesRowDetail {
  title: string;
  from: string;
  to: string;
  count: number;
  cashierId?: string;
  cashierUnassigned?: boolean;
  hour?: number;
}

function isoWeekPeriod(value: string) {
  const match = /^(\d{4})-W(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const week = Number(match[2]);
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const monday = new Date(Date.UTC(year, 0, 4 - ((jan4.getUTCDay() + 6) % 7) + (week - 1) * 7));
  const sunday = new Date(monday);
  sunday.setUTCDate(sunday.getUTCDate() + 6);
  return { from: monday.toISOString().slice(0, 10), to: sunday.toISOString().slice(0, 10) };
}

function monthPeriod(value: string) {
  const match = /^(\d{4})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  return { from: `${match[1]}-${match[2]}-01`, to: new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10) };
}

export function Period({ from, to, setFrom, setTo }: { from: string; to: string; setFrom: (v: string) => void; setTo: (v: string) => void }) {
  return (
    <div className="flex flex-wrap items-end gap-2">
      <Field label="From"><Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
      <Field label="To"><Input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
      {[['Today', 0], ['7 days', 6], ['30 days', 29]].map(([l, d]) => <Button key={l as string} size="sm" variant="secondary" onClick={() => { setFrom(daysAgoLocal(d as number)); setTo(todayLocal()); }}>{l}</Button>)}
    </div>
  );
}

export function ReportsPage() {
  const { can, has } = useAuth();
  // Reports › <report> menu entries open one report (/reports/<view>); /reports shows every report as tabs.
  const { view: viewKey } = useParams();
  const view = viewKey ? REPORT_VIEWS[viewKey] : undefined;
  const [tabState, setTab] = useState('daily');
  const tab = view ? (view.custom ? `custom:${view.custom}` : view.tab!) : tabState;
  const [from, setFrom] = useState(daysAgoLocal(6));
  const [to, setTo] = useState(todayLocal());
  const [groupByState, setGroupBy] = useState('day');
  const groupBy = view?.groupBy ?? (view && view.tab !== 'sales' ? 'day' : groupByState);
  const [salesRowDetail, setSalesRowDetail] = useState<SalesRowDetail | null>(null);
  const [deadDays, setDeadDays] = useState(30);
  useEffect(() => setDeadDays(view?.days ?? 30), [viewKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const [leadDays, setLeadDays] = useState(7);
  const period = { from, to };
  const q = useQuery({
    queryKey: ['report', viewKey ?? '', tab, from, to, groupBy, deadDays, leadDays],
    enabled: !viewKey || Boolean(view),
    queryFn: () => {
      if (view?.custom) return loadCustomView(view.custom, period, (x) => can(x as any));
      const map: Record<string, [string, Record<string, unknown>]> = {
        sales: ['/reports/sales', { ...period, groupBy }], profit: ['/reports/profit', period], inventory: ['/reports/inventory-valuation', {}], receivables: ['/reports/receivables', {}],
        payables: ['/reports/payables', {}], exceptions: ['/reports/exceptions', period], tax: ['/reports/tax', period], branches: ['/reports/branches', period], shifts: ['/reports/shifts', period],
        losses: ['/reports/losses', period], expenses: ['/reports/expenses', period], purchases: ['/reports/purchases', period], activity: ['/reports/activity', period],
        daily: ['/reports/daily-summary', period], returns: ['/reports/returns', period], basket: ['/reports/basket', period], discounts: ['/reports/discounts', period],
        performance: ['/reports/product-performance', period], dead: ['/reports/dead-stock', { ...period, days: deadDays }], reorder: ['/reports/reorder', { ...period, leadDays }],
      };
      const [path, query] = map[tab];
      return api<any>(path, { query });
    },
  });
  const tabs = [
    { key: 'daily', label: 'Daily summary' }, { key: 'sales', label: 'Sales' }, { key: 'basket', label: 'Baskets & peak hours' }, { key: 'returns', label: 'Returns' }, { key: 'discounts', label: 'Discounts' },
    ...(can('reports.financial') ? [{ key: 'performance', label: 'Product performance' }] : []), { key: 'dead', label: 'Dead stock' }, ...(can('inventory.read') ? [{ key: 'reorder', label: 'Reorder' }] : []), ...(can('reports.financial') ? [{ key: 'profit', label: 'Profit & cash' }, { key: 'inventory', label: 'Stock value' }, { key: 'tax', label: 'Tax' }, { key: 'purchases', label: 'Purchases' }, { key: 'expenses', label: 'Expenses' }] : []),
    ...(can('reports.financial') && has('customerCredit') ? [{ key: 'receivables', label: 'Receivables' }] : []), ...(can('reports.financial') ? [{ key: 'payables', label: 'Payables' }] : []),
    { key: 'exceptions', label: 'Voids & discounts' }, { key: 'losses', label: 'Losses' }, { key: 'shifts', label: 'Cashier shifts' }, ...(has('multiBranch') ? [{ key: 'branches', label: 'Branches' }] : []), ...(can('audit.read') ? [{ key: 'activity', label: 'User activity' }] : []),
  ];
  const d = q.data;
  const reportRef = useRef<HTMLDivElement>(null);
  // Table or graph, remembered on this computer.
  const [mode, setModeState] = useState<'table' | 'graph'>(() => { try { return localStorage.getItem('afey.reportMode') === 'graph' ? 'graph' : 'table'; } catch { return 'table'; } });
  const setMode = (m: 'table' | 'graph') => { setModeState(m); try { localStorage.setItem('afey.reportMode', m); } catch { /* ignore */ } };
  const tabLabel = view?.title ?? tabs.find((x) => x.key === tab)?.label ?? 'Report';
  const noPeriod = view?.noPeriod ?? ['inventory', 'receivables', 'payables', 'dead', 'reorder'].includes(tab);
  const periodText = from === to ? date(from) : `${date(from)} to ${date(to)}`;
  const reportMeta: [string, string][] = [
    ...(view?.custom === 'balance' ? [['As at', date(to)] as [string, string]] : !noPeriod ? [['Period', periodText] as [string, string]] : [['As at', dateTime(new Date())] as [string, string]]),
    ...(tab === 'sales' && !view?.groupBy ? [['Grouped by', groupBy] as [string, string]] : []),
    ...(tab === 'dead' ? [['No sale for', `${deadDays} days`] as [string, string]] : []),
    ...(tab === 'reorder' ? [['Supplier lead time', `${leadDays} days`] as [string, string]] : []),
  ];
  const openSalesRow = (row: any) => {
    if (groupBy === 'cashier') {
      setSalesRowDetail({ title: row.name ?? 'Cashier', from, to, count: row.count ?? 0, ...(row._id ? { cashierId: String(row._id) } : { cashierUnassigned: true }) });
      return;
    }
    let bounds: { from: string; to: string } | null = null;
    if (groupBy === 'day' && /^\d{4}-\d{2}-\d{2}$/.test(String(row._id))) bounds = { from: row._id, to: row._id };
    else if (groupBy === 'week') bounds = isoWeekPeriod(String(row._id));
    else if (groupBy === 'month') bounds = monthPeriod(String(row._id));
    if (!bounds && groupBy !== 'hour') return;
    if (bounds) bounds = { from: bounds.from < from ? from : bounds.from, to: bounds.to > to ? to : bounds.to };
    const hour = groupBy === 'hour' ? Number(/^(\d{2}):00$/.exec(String(row._id))?.[1]) : undefined;
    if (groupBy === 'hour' && (!Number.isInteger(hour) || hour! < 0 || hour! > 23)) return;
    setSalesRowDetail({ title: `${row._id}`, from: bounds?.from ?? from, to: bounds?.to ?? to, count: row.count ?? 0, ...(hour !== undefined ? { hour } : {}) });
  };
  const csvTabs = ['sales', 'inventory', 'shifts', 'branches', 'losses', 'purchases', 'activity', 'daily', 'returns', 'performance', 'dead', 'reorder'];
  const csvPath: Record<string, string> = { sales: '/reports/sales', inventory: '/reports/inventory-valuation', daily: '/reports/daily-summary', performance: '/reports/product-performance', dead: '/reports/dead-stock', reorder: '/reports/reorder' };
  if (viewKey && !view) return <Navigate to="/reports" replace />;
  return (
    <div>
      <PageHeader title={view?.title ?? 'Reports'} subtitle={view ? `${view.subtitle}. Periods use the business timezone.` : 'Periods use the business timezone'} actions={<>
        {d && !q.isLoading && !q.error && <ReportActions target={reportRef} title={tabLabel} subtitle={view?.subtitle} meta={reportMeta} csv={!(view?.csv || (!view?.custom && csvTabs.includes(tab)))} />}
        {view?.csv && <Button variant="secondary" onClick={() => download(view.csv!, `${viewKey}.csv`, { ...period, format: 'csv' })}><Icon name="download" className="h-4 w-4" />CSV</Button>}
        {!view?.custom && csvTabs.includes(tab) && <Button variant="secondary" onClick={() => download(csvPath[tab] ?? `/reports/${tab}`, `${tab}.csv`, { ...period, groupBy, days: deadDays, leadDays, format: 'csv' })}><Icon name="download" className="h-4 w-4" />CSV</Button>}
      </>} />
      {!view && <Tabs tabs={tabs} value={tab} onChange={setTab} />}
      <div className="mb-3 inline-flex rounded-md border border-ink-200 p-0.5 dark:border-ink-700" role="radiogroup" aria-label="Report view">
        {(['table', 'graph'] as const).map((m) => <button key={m} type="button" role="radio" aria-checked={mode === m} onClick={() => setMode(m)} className={`rounded px-3 py-1 text-[12px] font-semibold ${mode === m ? 'bg-brand-500 text-white' : 'text-ink-600 dark:text-ink-300'}`}>{m === 'table' ? 'Table' : 'Graph'}</button>)}
      </div>
      {!noPeriod && <div className="mb-4"><Period from={from} to={to} setFrom={setFrom} setTo={setTo} /></div>}
      {tab === 'dead' && <div className="mb-4 max-w-xs"><Field label="No sale for (days)"><Input type="number" min={1} value={deadDays} onChange={(e) => setDeadDays(Math.max(1, Number(e.target.value) || 30))} /></Field></div>}
      {tab === 'reorder' && <div className="mb-4 max-w-xs"><Field label="Supplier lead time (days)"><Input type="number" min={0} value={leadDays} onChange={(e) => setLeadDays(Math.max(0, Number(e.target.value) || 0))} /></Field></div>}
      {q.isLoading ? <Loading /> : q.error ? <ErrorBox error={q.error} /> : (
        <div ref={reportRef}>
          {mode === 'graph' ? (d ? <div className="space-y-3">
            {tab === 'sales' && !view?.groupBy && <Select aria-label="Group by" className="max-w-xs" value={groupBy} onChange={(e) => setGroupBy(e.target.value)} options={['day', 'week', 'month', 'hour', 'weekday', 'product', 'category', 'department', 'brand', 'cashier', 'branch', 'till', 'paymentMethod', 'customer', 'salesRep'].map((x) => ({ value: x, label: `By ${x}` }))} />}
            <AutoChart key={`${viewKey ?? ''}:${tab}:${groupBy}`} data={d} />
          </div> : null) : <>
          {view?.custom && d && <CustomView custom={view.custom} d={d} />}
          {tab === 'sales' && (
            <div className="space-y-4">
              {!view?.groupBy && <Select className="max-w-xs" value={groupBy} onChange={(e) => setGroupBy(e.target.value)} options={['day', 'week', 'month', 'hour', 'weekday', 'product', 'category', 'department', 'brand', 'cashier', 'branch', 'till', 'paymentMethod', 'customer', 'salesRep'].map((x) => ({ value: x, label: `By ${x}` }))} />}
              {['day', 'week', 'month', 'hour'].includes(groupBy) && <Card><BarChart data={d.data.map((r: any) => ({ label: r._id, value: r.grossCents }))} format={money} /></Card>}
              <div className="card"><DataTable rows={d.data.map((r: any, i: number) => ({ ...r, id: String(r._id ?? i) }))} columns={[
                { key: 'k', header: ({ cashier: 'User', customer: 'Customer', brand: 'Brand', paymentMethod: 'Payment method', salesRep: 'Sales rep' } as Record<string, string>)[groupBy] ?? groupBy[0]!.toUpperCase() + groupBy.slice(1), render: (r: any) => r.name ?? r._id ?? '—' },
                ...(d.data[0]?.count !== undefined ? [{ key: 'c', header: 'Count', className: 'num', render: (r: any) => r.count }] : []),
                ...(d.data[0]?.qty !== undefined ? [{ key: 'q', header: 'Qty', className: 'num', render: (r: any) => qty(r.qty) }] : []),
                { key: 'g', header: 'Sales (incl. tax)', className: 'num', render: (r: any) => money(r.grossCents) },
                ...(can('reports.financial') && d.data[0]?.grossProfitCents !== undefined ? [{ key: 'p', header: 'Gross profit', className: 'num', render: (r: any) => money(r.grossProfitCents) }] : []),
                ...(d.data[0]?.discountCents !== undefined ? [{ key: 'd', header: 'Discounts', className: 'num', render: (r: any) => money(r.discountCents) }] : []),
                ...(['day', 'week', 'month', 'hour', 'cashier'].includes(groupBy) ? [{ key: 'records', header: 'Records', className: 'num', render: (r: any) => <Button size="sm" variant="secondary" onClick={() => openSalesRow(r)}><Icon name="eye" className="h-4 w-4" />View</Button> }] : []),
              ]} /></div>
            </div>
          )}
          {tab === 'profit' && (() => {
            const r = d.data[0];
            return (
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <Stat label="Gross sales (incl. tax)" value={money(r.grossSalesCents)} hint={`${r.salesCount} sales`} />
                <Stat label="Returns" value={money(r.returnsCents)} />
                <Stat label="Net revenue (excl. tax)" value={money(r.netRevenueCents)} />
                <Stat label="Output tax" value={money(r.outputTaxCents)} />
                <Stat label="Cost of goods sold" value={money(r.cogsCents)} />
                <Stat label="Gross profit" value={money(r.grossProfitCents)} hint={`Margin ${(r.grossMarginBp / 100).toFixed(1)}%`} tone={r.grossProfitCents < 0 ? 'red' : 'green'} />
                <Stat label="Expenses" value={money(r.expensesCents)} />
                <Stat label="Operating profit" value={money(r.operatingProfitCents)} tone={r.operatingProfitCents < 0 ? 'red' : 'green'} />
                <Stat label="Cash actually received" value={money(r.cashReceivedCents)} hint="Payments collected less refunds paid" />
                <Stat label="Sold on credit" value={money(r.creditSalesCents)} hint="Receivable, not cash" />
              </div>
            );
          })()}
          {tab === 'inventory' && <><div className="mb-3 grid grid-cols-2 gap-3 sm:grid-cols-3"><Stat label="Stock value at cost" value={money(d.totalValueCents)} hint="Weighted average cost" /><Stat label="Retail value" value={money(d.retailValueCents)} /></div><div className="card"><DataTable rows={d.data} columns={[{ key: 'n', header: 'Product', render: (r: any) => r.name }, { key: 'q', header: 'Qty', className: 'num', render: (r: any) => `${qty(r.qty)} ${r.unit}` }, { key: 'c', header: 'Avg cost', className: 'num', render: (r: any) => money(r.avgCostCents) }, { key: 'v', header: 'Value', className: 'num', render: (r: any) => money(r.valueCents) }]} /></div></>}
          {(tab === 'receivables' || tab === 'payables') && <div className="card"><div data-report-text className="p-3 font-semibold">Total {money(d.totalCents)}</div><DataTable rows={d.data} columns={[{ key: 'n', header: tab === 'receivables' ? 'Customer' : 'Supplier', render: (r: any) => (r.customer ?? r.supplier)?.name }, ...[['current', 'Current'], ['d1_30', '1-30'], ['d31_60', '31-60'], ['d61_90', '61-90'], ['d90plus', '90+'], ['total', 'Total']].map(([k, l]) => ({ key: k, header: l, className: 'num', render: (r: any) => money(r[k]) }))]} /></div>}
          {tab === 'tax' && <div className="grid gap-3 sm:grid-cols-4"><Stat label="Output tax" value={money(d.data.outputTaxCents)} /><Stat label="Input tax" value={money(d.data.inputTaxCents)} /><Stat label="Net payable" value={money(d.data.netTaxPayableCents)} /><Card className="sm:col-span-4" title="Output tax by rate"><p data-report-text className="text-sm text-ink-500">{d.data.note}</p><div data-lines="VAT rate|Net · tax">{d.data.outputByRate.map((r: any) => <div data-line key={r.rateBp} className="flex justify-between text-sm"><span>{r.rateBp / 100}%</span><span>net {money(r.netCents)} · tax {money(r.taxCents)}</span></div>)}</div></Card></div>}
          {tab === 'exceptions' && <div className="grid gap-4 lg:grid-cols-3"><Stat label="Voided" value={money(d.data.totals.voidsCents)} hint={`${d.data.voids.length} sales`} /><Stat label="Returned" value={money(d.data.totals.returnsCents)} hint={`${d.data.returns.length} returns`} /><Stat label="Discounts given" value={money(d.data.totals.discountsCents)} hint={`${d.data.discounts.length} sales`} /><Card title="Supervisor overrides" className="lg:col-span-3"><ul className="text-sm">{d.data.overrides.map((s: any) => <li data-report-text key={s._id}>{s.number}: {s.overrides.map((o: any) => o.action).join('; ')}</li>)}</ul></Card></div>}
          {['branches', 'shifts', 'losses', 'purchases', 'activity'].includes(tab) && <div className="card"><DataTable rows={d.data.map((r: any, i: number) => ({ ...r, id: String(i) }))} columns={Object.keys(d.data[0] ?? {}).filter((k) => !['_id', 'productId', 'warehouseId'].includes(k)).map((k) => ({ key: k, header: k.replace(/Cents$/, '').replace(/([A-Z])/g, ' $1'), className: /Cents$|count|qty/i.test(k) ? 'num' : undefined, render: (r: any) => (/Cents$/.test(k) ? money(r[k]) : /At$/.test(k) ? dateTime(r[k]) : typeof r[k] === 'object' ? JSON.stringify(r[k]) : String(r[k] ?? '')) }))} /></div>}
          {tab === 'daily' && <RetailDaily d={d} />}
          {tab === 'basket' && <RetailBasket d={d.data} />}
          {tab === 'returns' && <RetailReturns d={d.data} />}
          {tab === 'discounts' && <RetailDiscounts d={d.data} />}
          {tab === 'performance' && <RetailPerformance d={d} />}
          {tab === 'dead' && <><div className="mb-3 grid grid-cols-2 gap-3 sm:grid-cols-3"><Stat label="Value tied up" value={money(d.totalValueCents)} hint={`${d.data.length} products without a sale in ${d.days} days`} tone={d.totalValueCents ? 'red' : undefined} /></div><div className="card"><DataTable rows={d.data.map((r: any) => ({ ...r, id: r.productId }))} empty="Every stocked product sold recently" columns={[{ key: 'n', header: 'Product', render: (r: any) => r.name }, { key: 'q', header: 'On hand', className: 'num', render: (r: any) => `${qty(r.qty)} ${r.unit}` }, { key: 'v', header: 'Cost value', className: 'num', render: (r: any) => money(r.valueCents) }, { key: 'rv', header: 'Retail value', className: 'num', render: (r: any) => money(r.retailValueCents) }, { key: 'l', header: 'Last sold', render: (r: any) => (r.lastSoldAt ? `${dateTime(r.lastSoldAt)} (${r.daysSinceSale} d)` : 'Never') }, { key: 'sg', header: 'Suggested action', render: (r: any) => <span className="text-xs">{r.suggestion}</span> }]} /></div></>}
          {tab === 'reorder' && <><div className="mb-3 grid grid-cols-2 gap-3 sm:grid-cols-3"><Stat label="Products to reorder" value={String(d.data.length)} /><Stat label="Estimated cost" value={money(d.totalCostCents)} hint={`Sales rate of the last ${d.params.days} days, cover ${d.params.leadDays + d.params.coverDays} days`} /></div><div className="card"><DataTable rows={d.data.map((r: any) => ({ ...r, id: r.productId }))} empty="Nothing needs reordering" columns={[{ key: 'n', header: 'Product', render: (r: any) => r.name }, { key: 's', header: 'Last supplier', render: (r: any) => r.supplier || '—' }, { key: 'h', header: 'On hand', className: 'num', render: (r: any) => qty(r.onHand) }, { key: 'o', header: 'On order', className: 'num', render: (r: any) => qty(r.onOrder) }, { key: 'a', header: 'Sells / day', className: 'num', render: (r: any) => r.avgDailySales }, { key: 'd', header: 'Days left', className: 'num', render: (r: any) => (r.daysLeft ?? '—') }, { key: 'q', header: 'Order', className: 'num font-semibold', render: (r: any) => `${qty(r.suggestQty)} ${r.unit}` }, { key: 'c', header: 'Est. cost', className: 'num', render: (r: any) => money(r.estCostCents) }]} /></div></>}
          {tab === 'expenses' && <div className="grid gap-4 lg:grid-cols-2"><Card title="By category"><div data-lines="Category|Amount">{d.data.map((r: any) => <div data-line key={r._id} className="flex justify-between text-sm"><span>{r._id}</span><span>{money(r.totalCents)}</span></div>)}</div></Card><Card title="Cash movements"><div data-lines="Movement|Amount">{d.cashMovements.map((r: any) => <div data-line key={r._id} className="flex justify-between text-sm"><span>{r._id}</span><span>{money(r.totalCents)}</span></div>)}</div></Card></div>}
          </>}
        </div>
      )}
      {salesRowDetail && <SalesRowDetailModal key={`${salesRowDetail.title}:${salesRowDetail.from}:${salesRowDetail.to}:${salesRowDetail.cashierId ?? ''}:${salesRowDetail.cashierUnassigned ? 'unassigned' : ''}:${salesRowDetail.hour ?? ''}`} detail={salesRowDetail} onClose={() => setSalesRowDetail(null)} />}
    </div>
  );
}

function SalesRowDetailModal({ detail, onClose }: { detail: SalesRowDetail; onClose: () => void }) {
  const [page, setPage] = useState(1);
  const limit = 50;
  const report = useQuery({
    queryKey: ['report-sales-row-details', detail.from, detail.to, detail.cashierId, detail.cashierUnassigned, detail.hour, page],
    queryFn: () => api<{ data: any[]; total: number }>('/reports/transactions', { query: { from: detail.from, to: detail.to, cashierId: detail.cashierId, unassignedCashier: detail.cashierUnassigned ? 'true' : undefined, hour: detail.hour, excludeVoided: true, page, limit } }),
  });
  const rows = report.data?.data ?? [];
  const total = report.data?.total ?? detail.count;
  return (
    <Modal open onClose={onClose} title={`Sales records · ${detail.title}`} subtitle={`${date(detail.from)}${detail.from === detail.to ? '' : ` to ${date(detail.to)}`} · ${detail.count} sales`} size="xl">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Stat label="Sales in this row" value={String(detail.count)} />
        {!report.isLoading && !report.error && total !== detail.count && <p className="text-xs text-amber-700">The list contains {total} sales; the report row counted {detail.count}.</p>}
      </div>
      <div className="card">
        <DataTable rows={rows.map((r: any) => ({ ...r, id: r.number }))} loading={report.isLoading} error={report.error} empty="No sales in this row" columns={[
          { key: 'receipt', header: 'Receipt', render: (r: any) => r.number },
          { key: 'time', header: 'Time', render: (r: any) => dateTime(r.completedAt) },
          { key: 'cashier', header: 'Cashier', render: (r: any) => r.cashier || '—' },
          { key: 'till', header: 'Till', render: (r: any) => r.till || '—' },
          { key: 'customer', header: 'Customer', render: (r: any) => r.customer || 'Walk-in' },
          { key: 'items', header: 'Items', className: 'num', render: (r: any) => qty(r.items) },
          { key: 'paid', header: 'Paid with', render: (r: any) => r.paidWith },
          { key: 'discount', header: 'Discount', className: 'num', render: (r: any) => r.discountCents ? money(r.discountCents) : '—' },
          { key: 'total', header: 'Total', className: 'num font-semibold', render: (r: any) => money(r.totalCents) },
          { key: 'status', header: 'Status', render: (r: any) => r.status === 'completed' ? 'completed' : <StatusBadge status={r.status} /> },
        ]} page={page} total={total} limit={limit} onPage={setPage} />
      </div>
    </Modal>
  );
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const pct = (bp: number) => `${(bp / 100).toFixed(1)}%`;

function RetailDaily({ d }: { d: any }) {
  const t = d.totals ?? {};
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Sales (incl. tax)" value={money(t.grossCents ?? 0)} hint={`${t.salesCount ?? 0} receipts · average ${money(t.avgBasketCents ?? 0)}`} />
        <Stat label="Money collected" value={money(t.netCollectedCents ?? 0)} hint="Cash, M-Pesa, card and bank less refunds paid" />
        <Stat label="Returns" value={money(t.returnsCents ?? 0)} hint={`${t.returnsCount ?? 0} returns`} tone={t.returnsCents ? 'red' : undefined} />
        <Stat label="Voids" value={money(t.voidsCents ?? 0)} hint={`${t.voidsCount ?? 0} voided`} tone={t.voidsCount ? 'red' : undefined} />
      </div>
      <div className="card"><DataTable rows={d.data.map((r: any) => ({ ...r, id: r.date }))} empty="No trading in this period" columns={[
        { key: 'd', header: 'Day', render: (r: any) => r.date }, { key: 'c', header: 'Receipts', className: 'num', render: (r: any) => r.salesCount },
        { key: 'g', header: 'Sales', className: 'num', render: (r: any) => money(r.grossCents) }, { key: 'di', header: 'Discounts', className: 'num', render: (r: any) => money(r.discountCents) },
        { key: 't', header: 'Tax', className: 'num', render: (r: any) => money(r.taxCents) }, { key: 'ca', header: 'Cash', className: 'num', render: (r: any) => money(r.cashCents) },
        { key: 'm', header: 'M-Pesa', className: 'num', render: (r: any) => money(r.mpesaCents) }, { key: 'cd', header: 'Card', className: 'num', render: (r: any) => money(r.cardCents) },
        { key: 'cr', header: 'Credit', className: 'num', render: (r: any) => money(r.creditCents) }, { key: 'r', header: 'Returns', className: 'num', render: (r: any) => money(r.returnsCents) },
        { key: 'v', header: 'Voids', className: 'num', render: (r: any) => (r.voidsCount ? `${r.voidsCount} · ${money(r.voidsCents)}` : '—') },
        { key: 'n', header: 'Collected', className: 'num font-semibold', render: (r: any) => money(r.netCollectedCents) },
      ]} /></div>
    </div>
  );
}

function RetailBasket({ d }: { d: any }) {
  const s = d.summary;
  const max = Math.max(1, ...d.heatmap.map((h: any) => h.count));
  const hours = Array.from({ length: 24 }, (_, h) => h).filter((h) => d.heatmap.some((x: any) => x.hour === h) || (h >= 7 && h <= 21));
  const cell = (wd: number, h: number) => d.heatmap.find((x: any) => x.weekday === wd && x.hour === h);
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Transactions" value={String(s.transactions)} />
        <Stat label="Average basket" value={money(s.avgBasketCents)} hint={`${s.avgLines} lines · ${s.avgUnits} units`} />
        <Stat label="Largest basket" value={money(s.largestCents)} />
        <Stat label="Known customers" value={pct(s.identifiedCustomersBp)} hint="Sales linked to a customer (loyalty)" />
      </div>
      <Card title="Basket sizes (KES)"><BarChart data={d.buckets.map((b: any) => ({ label: b.label, value: b.count }))} format={(v: number) => String(v)} /></Card>
      <Card title="Busy hours (receipts)">
        <div className="overflow-x-auto">
          <table className="text-xs">
            <thead><tr><th className="px-1" />{hours.map((h) => <th key={h} className="px-1 font-normal text-ink-500">{String(h).padStart(2, '0')}</th>)}</tr></thead>
            <tbody>{[2, 3, 4, 5, 6, 7, 1].map((wd) => (
              <tr key={wd}><td className="pr-2 text-ink-500">{WEEKDAYS[wd - 1]}</td>{hours.map((h) => {
                const c = cell(wd, h);
                return <td key={h} title={c ? `${c.count} receipts · ${money(c.grossCents)}` : ''} className="h-7 w-8 rounded text-center tabular-nums" style={{ background: c ? `rgba(16,185,129,${0.15 + 0.85 * (c.count / max)})` : undefined }}>{c?.count ?? ''}</td>;
              })}</tr>
            ))}</tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

function RetailReturns({ d }: { d: any }) {
  const rows = (x: any[], label: (r: any) => string) => <div data-lines="|Count · refunded">{x.map((r: any, i: number) => <div data-line key={i} className="flex justify-between text-sm"><span>{label(r)}</span><span className="tabular-nums">{r.count ?? qty(r.qty)} · {money(r.refundCents)}</span></div>)}</div>;
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
        <Stat label="Refunded" value={money(d.summary.refundCents)} hint={`${d.summary.count} returns`} tone={d.summary.refundCents ? 'red' : undefined} />
        <Stat label="Return rate" value={pct(d.summary.returnRateBp)} hint={`of ${money(d.summary.salesCents)} sales`} />
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="By reason">{rows(d.byReason, (r) => r.name)}</Card>
        <Card title="By refund method">{rows(d.byMethod, (r) => r._id)}</Card>
        <Card title="By staff">{rows(d.byCashier, (r) => `${r.name}${r.approved ? ` (${r.approved} approved)` : ''}`)}</Card>
      </div>
      <Card title="Most returned products"><DataTable rows={d.byProduct.map((r: any) => ({ ...r, id: String(r._id) }))} empty="No returns" columns={[{ key: 'n', header: 'Product', render: (r: any) => r.name }, { key: 'q', header: 'Qty', className: 'num', render: (r: any) => qty(r.qty) }, { key: 'rs', header: 'Back to shelf', className: 'num', render: (r: any) => qty(r.restockedQty) }, { key: 'a', header: 'Refunded', className: 'num', render: (r: any) => money(r.refundCents) }]} /></Card>
    </div>
  );
}

function RetailDiscounts({ d }: { d: any }) {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3"><Stat label="Discounts given" value={money(d.totalCents)} /></div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="By cashier"><DataTable rows={d.byCashier.map((r: any) => ({ ...r, id: String(r._id) }))} empty="No discounts" columns={[{ key: 'n', header: 'Cashier', render: (r: any) => r.name }, { key: 'c', header: 'Sales', className: 'num', render: (r: any) => r.count }, { key: 'a', header: 'Discount', className: 'num', render: (r: any) => money(r.discountCents) }, { key: 'r', header: 'Rate', className: 'num', render: (r: any) => pct(r.rateBp) }]} /></Card>
        <Card title="By promotion"><DataTable rows={d.byPromotion.map((r: any) => ({ ...r, id: String(r._id) }))} empty="No promotions used" columns={[{ key: 'n', header: 'Promotion', render: (r: any) => r.name }, { key: 'c', header: 'Lines', className: 'num', render: (r: any) => r.count }, { key: 'a', header: 'Discount', className: 'num', render: (r: any) => money(r.discountCents) }, { key: 's', header: 'Sales', className: 'num', render: (r: any) => money(r.salesCents) }]} /></Card>
      </div>
      <Card title="By product"><DataTable rows={d.byProduct.map((r: any) => ({ ...r, id: String(r._id) }))} empty="No discounts" columns={[{ key: 'n', header: 'Product', render: (r: any) => r.name }, { key: 'c', header: 'Lines', className: 'num', render: (r: any) => r.count }, { key: 'a', header: 'Discount', className: 'num', render: (r: any) => money(r.discountCents) }]} /></Card>
    </div>
  );
}

function RetailPerformance({ d }: { d: any }) {
  const tone = (c: string) => (c === 'A' ? 'green' : c === 'B' ? 'blue' : 'gray') as 'green';
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-3 gap-3">{d.classes.map((c: any) => <Stat key={c.class} label={`Class ${c.class}`} value={money(c.netCents)} hint={`${c.products} products · ${c.class === 'A' ? 'top 80% of revenue' : c.class === 'B' ? 'next 15%' : 'last 5%'}`} />)}</div>
      <div className="card"><DataTable rows={d.data.map((r: any) => ({ ...r, id: String(r.productId) }))} empty="No sales in this period" columns={[
        { key: 'r', header: '#', className: 'num', render: (r: any) => r.rank }, { key: 'n', header: 'Product', render: (r: any) => r.name }, { key: 'c', header: 'ABC', render: (r: any) => <Badge tone={tone(r.abc)}>{r.abc}</Badge> },
        { key: 'q', header: 'Qty sold', className: 'num', render: (r: any) => qty(r.qtySold) }, { key: 'g', header: 'Sales', className: 'num', render: (r: any) => money(r.grossCents) },
        { key: 'p', header: 'Gross profit', className: 'num', render: (r: any) => money(r.grossProfitCents) }, { key: 'm', header: 'Margin', className: 'num', render: (r: any) => pct(r.marginBp) },
        { key: 's', header: 'Share', className: 'num', render: (r: any) => pct(r.shareBp) }, { key: 'h', header: 'On hand', className: 'num', render: (r: any) => qty(r.onHand) },
        { key: 'dc', header: 'Days of cover', className: 'num', render: (r: any) => (r.daysOfCover ?? '—') },
      ]} /></div>
    </div>
  );
}

/**
 * Expenses: what the shop spends outside buying stock. Tabs for the list (with approvals), the month's
 * budgets and the bills that come every month.
 */
export function ExpensesPage() {
  const { can } = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const [tab, setTab] = useState('list');
  const [status, setStatus] = useState('');
  const list = useQuery({ queryKey: ['expenses', status], queryFn: () => api<{ data: any[]; pendingApproval: number }>('/expenses', { query: { limit: 50, status: status || undefined } }) });
  const accounts = useQuery({ queryKey: ['money-accounts'], queryFn: () => api<{ data: any[] }>('/accounting/money-accounts').then((r) => r.data).catch(() => []) });
  const [open, setOpen] = useState<any>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const approve = can('expenses.approve');
  const refresh = () => qc.invalidateQueries({ queryKey: ['expenses'] });

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const f = open;
      const body = { category: f.category, amountCents: f.amountCents, method: f.method, payee: f.payee || undefined, reference: f.reference || undefined, notes: f.notes || undefined, bankAccountId: f.bankAccountId || undefined, attachmentFileId: f.attachmentFileId || undefined, date: f.date || undefined };
      const r = await api<{ needsApproval?: boolean }>('/expenses', { body });
      setOpen(null);
      refresh();
      toast.success(r.needsApproval ? 'Recorded: it is waiting for a manager to approve it' : 'Saved');
    } catch (e) { setError(e); } finally { setBusy(false); }
  };
  const decide = (id: string, ok: boolean) => api(`/expenses/${id}/decide`, { body: { approve: ok } }).then(() => { refresh(); toast.success(ok ? 'Approved' : 'Turned down'); }).catch(toast.error);

  return (
    <div>
      <PageHeader title="Expenses" subtitle="Rent, power, transport and everything else the shop pays for" actions={<>
        <Button variant="secondary" onClick={() => download('/expenses', 'expenses.csv', { format: 'csv', limit: 1000 })}><Icon name="download" className="h-4 w-4" />CSV</Button>
        <Button onClick={() => { setError(null); setOpen({ category: '', amountCents: null, method: 'cash', payee: '', reference: '' }); }}><Icon name="plus" className="h-4 w-4" />Record expense</Button>
      </>} />
      <Tabs value={tab} onChange={setTab} tabs={[{ key: 'list', label: `Expenses${list.data?.pendingApproval ? ` (${list.data.pendingApproval} waiting)` : ''}` }, { key: 'budgets', label: 'Budgets' }, { key: 'recurring', label: 'Every month' }]} />

      {tab === 'list' && (
        <>
          <div className="mb-3 max-w-xs"><Field label="Show"><Select value={status} onChange={(e) => setStatus(e.target.value)} options={[{ value: '', label: 'All' }, { value: 'pending', label: 'Waiting for approval' }, { value: 'approved', label: 'Approved' }, { value: 'rejected', label: 'Turned down' }]} /></Field></div>
          <div className="card"><DataTable rows={list.data?.data} loading={list.isLoading} error={list.error} empty="No expenses yet" columns={[
            { key: 'n', header: 'Number', render: (r: any) => r.number }, { key: 'd', header: 'Date', render: (r: any) => dateTime(r.date) }, { key: 'c', header: 'Category', render: (r: any) => r.category },
            { key: 'p', header: 'Payee', render: (r: any) => r.payee ?? '' }, { key: 'm', header: 'Paid with', render: (r: any) => r.method },
            { key: 'b', header: 'From account', render: (r: any) => accounts.data?.find((a: any) => a._id === r.bankAccountId)?.name ?? '' },
            { key: 'a', header: 'Amount', className: 'num font-semibold', render: (r: any) => money(r.amountCents) },
            { key: 's', header: 'Status', render: (r: any) => (r.status === 'approved' ? <Badge tone="green">approved</Badge> : r.status === 'pending' ? <Badge tone="amber">waiting</Badge> : <Badge tone="red">turned down</Badge>) },
            ...(approve ? [{ key: 'x', header: '', render: (r: any) => (r.status === 'pending' ? <div className="flex gap-1"><Button size="sm" onClick={() => decide(r._id, true)}>Approve</Button><Button size="sm" variant="ghost" onClick={() => decide(r._id, false)}>Turn down</Button></div> : null) }] : []),
          ]} /></div>
        </>
      )}
      {tab === 'budgets' && <Budgets />}
      {tab === 'recurring' && <RecurringExpenses accounts={accounts.data ?? []} />}

      {open && (
        <Modal open onClose={() => setOpen(null)} title="Record expense" footer={<Button loading={busy} onClick={save}>Save</Button>}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Category"><Input list="exp-cats" value={open.category} onChange={(e) => setOpen({ ...open, category: e.target.value })} /><datalist id="exp-cats">{['Rent', 'Electricity', 'Water', 'Transport', 'Salaries', 'Airtime', 'Repairs', 'Licences'].map((c) => <option key={c} value={c} />)}</datalist></Field>
            <Field label="Amount"><MoneyInput value={open.amountCents} onChange={(v) => setOpen({ ...open, amountCents: v })} /></Field>
            <Field label="Paid with"><Select value={open.method} onChange={(e) => setOpen({ ...open, method: e.target.value })} options={['cash', 'mpesa', 'bank', 'card', 'other'].map((x) => ({ value: x, label: x }))} /></Field>
            {accounts.data?.length ? <Field label="From which account" hint="Keeps the account balance right"><Select value={open.bankAccountId ?? ''} onChange={(e) => setOpen({ ...open, bankAccountId: e.target.value })} placeholder="Not set" options={accounts.data.map((a: any) => ({ value: a._id, label: a.name }))} /></Field> : null}
            <Field label="Payee"><Input value={open.payee} onChange={(e) => setOpen({ ...open, payee: e.target.value })} /></Field>
            <Field label="Date"><Input type="date" value={open.date ?? ''} onChange={(e) => setOpen({ ...open, date: e.target.value })} /></Field>
            <Field label="Reference"><Input value={open.reference} onChange={(e) => setOpen({ ...open, reference: e.target.value })} /></Field>
            <div className="sm:col-span-2"><BillAttachment fileId={open.attachmentFileId} onChange={(id) => setOpen({ ...open, attachmentFileId: id })} /></div>
            <Field label="Notes" className="sm:col-span-2"><Input value={open.notes ?? ''} onChange={(e) => setOpen({ ...open, notes: e.target.value })} /></Field>
          </div>
          <ErrorBox error={error} />
        </Modal>
      )}
    </div>
  );
}

/** A photo or PDF of the bill, kept with the expense. */
function BillAttachment({ fileId, onChange }: { fileId?: string; onChange: (id: string) => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const upload = async (file: File) => {
    if (file.size > 3 * 1024 * 1024) return toast.error('The file must be smaller than 3 MB');
    setBusy(true);
    try {
      const base64 = await new Promise<string>((resolve) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1]); r.readAsDataURL(file); });
      const r = await api<{ data: { id: string } }>('/files', { body: { base64, purpose: 'attachment' } });
      onChange(r.data.id);
      toast.success('Bill attached');
    } catch (e) { toast.error(e); } finally { setBusy(false); }
  };
  return (
    <div>
      <div className="label">Photo of the bill (optional)</div>
      <div className="flex items-center gap-3">
        <label className="cursor-pointer"><span className="inline-flex rounded-lg border border-ink-300 px-3 py-2 text-sm hover:bg-ink-50 dark:border-ink-700 dark:hover:bg-ink-800">{busy ? 'Uploading…' : fileId ? 'Replace' : 'Attach a photo or PDF'}</span>
          <input type="file" accept="image/png,image/jpeg,image/webp,application/pdf" className="hidden" aria-label="Bill" onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} />
        </label>
        {fileId && <span className="text-xs text-emerald-700 dark:text-emerald-300">Attached</span>}
      </div>
    </div>
  );
}

/** What each category may be spent this month, and what has gone already. */
function Budgets() {
  const { can } = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const [period, setPeriod] = useState(() => new Date().toISOString().slice(0, 7));
  const q = useQuery({ queryKey: ['budgets', period], queryFn: () => api<any>('/budgets', { query: { period } }) });
  const [edit, setEdit] = useState<any>(null);
  const save = async () => {
    try {
      await api('/budgets', { method: 'PUT', body: { period, category: edit.category, amountCents: edit.amountCents ?? 0 } });
      setEdit(null);
      qc.invalidateQueries({ queryKey: ['budgets'] });
      toast.success('Budget set');
    } catch (e) { toast.error(e); }
  };
  const d = q.data;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Month"><Input type="month" value={period} onChange={(e) => setPeriod(e.target.value)} /></Field>
        {can('expenses.approve') && <Button onClick={() => setEdit({ category: '', amountCents: null })}><Icon name="plus" className="h-4 w-4" />Set a budget</Button>}
      </div>
      {!d ? <Loading /> : (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <Stat label="Budgeted this month" value={money(d.totals.budgetCents)} color="blue" icon="wallet" />
            <Stat label="Spent" value={money(d.totals.spentCents)} tone={d.totals.spentCents > d.totals.budgetCents && d.totals.budgetCents ? 'red' : undefined} />
            <Stat label="Left" value={money(Math.max(0, d.totals.budgetCents - d.totals.spentCents))} color="teal" icon="check" />
          </div>
          <div className="card"><DataTable rows={d.data.map((r: any) => ({ ...r, id: r._id }))} empty="No budgets set for this month" columns={[
            { key: 'c', header: 'Category', render: (r: any) => r.category },
            { key: 'b', header: 'Budget', className: 'num', render: (r: any) => money(r.amountCents) },
            { key: 's', header: 'Spent', className: 'num', render: (r: any) => money(r.spentCents) },
            { key: 'l', header: 'Left', className: 'num font-semibold', render: (r: any) => <span className={r.over ? 'text-red-600' : ''}>{money(r.leftCents)}</span> },
            { key: 'u', header: 'Used', className: 'num', render: (r: any) => <Badge tone={r.over ? 'red' : r.usedBp > 8000 ? 'amber' : 'green'}>{Math.round(r.usedBp / 100)}%</Badge> },
            ...(can('expenses.approve') ? [{ key: 'a', header: '', render: (r: any) => <Button size="sm" variant="ghost" onClick={() => setEdit({ category: r.category, amountCents: r.amountCents })}>Change</Button> }] : []),
          ]} /></div>
          {d.unbudgeted.length > 0 && (
            <Card title="Spent with no budget set">
              <div data-lines="Category|Spent">{d.unbudgeted.map((u: any) => <div data-line key={u.category} className="flex justify-between py-0.5 text-sm"><span>{u.category}</span><span className="tabular-nums">{money(u.spentCents)}</span></div>)}</div>
            </Card>
          )}
        </>
      )}
      {edit && (
        <Modal open onClose={() => setEdit(null)} title={`Budget for ${period}`} footer={<Button onClick={save}>Save</Button>}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Category"><Input value={edit.category} onChange={(e) => setEdit({ ...edit, category: e.target.value })} /></Field>
            <Field label="Amount for the month"><MoneyInput value={edit.amountCents} onChange={(v) => setEdit({ ...edit, amountCents: v })} /></Field>
          </div>
        </Modal>
      )}
    </div>
  );
}

/** Bills that come every month: the server records them on the day they are due. */
function RecurringExpenses({ accounts }: { accounts: any[] }) {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['recurring-expenses'], queryFn: () => api<{ data: any[] }>('/recurring-expenses').then((r) => r.data) });
  const [edit, setEdit] = useState<any>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ['recurring-expenses'] });
  const save = async () => {
    try {
      const body = { category: edit.category, amountCents: edit.amountCents, method: edit.method, payee: edit.payee || undefined, dayOfMonth: Number(edit.dayOfMonth) || 1, bankAccountId: edit.bankAccountId || undefined, active: edit.active !== false };
      if (edit._id) await api(`/recurring-expenses/${edit._id}`, { method: 'PATCH', body });
      else await api('/recurring-expenses', { body });
      setEdit(null);
      refresh();
      toast.success('Saved');
    } catch (e) { toast.error(e); }
  };
  return (
    <div className="space-y-3">
      <Button onClick={() => setEdit({ category: '', amountCents: null, method: 'bank', dayOfMonth: 1 })}><Icon name="plus" className="h-4 w-4" />Add a monthly bill</Button>
      <div className="card"><DataTable rows={(q.data ?? []).map((r) => ({ ...r, id: r._id }))} loading={q.isLoading} empty="No monthly bills set up" columns={[
        { key: 'c', header: 'Category', render: (r: any) => r.category },
        { key: 'p', header: 'Payee', render: (r: any) => r.payee ?? '' },
        { key: 'a', header: 'Amount', className: 'num', render: (r: any) => money(r.amountCents) },
        { key: 'd', header: 'Recorded on', render: (r: any) => `Day ${r.dayOfMonth} of the month` },
        { key: 'b', header: 'From account', render: (r: any) => accounts.find((a) => a._id === r.bankAccountId)?.name ?? r.method },
        { key: 'l', header: 'Last recorded', render: (r: any) => r.lastRunPeriod ?? 'never' },
        { key: 's', header: '', render: (r: any) => (r.active === false ? <Badge tone="gray">off</Badge> : <Badge tone="green">on</Badge>) },
        { key: 'x', header: '', render: (r: any) => <div className="flex gap-1"><Button size="sm" variant="ghost" onClick={() => setEdit({ ...r })}>Edit</Button><Button size="sm" variant="ghost" onClick={() => api(`/recurring-expenses/${r._id}`, { method: 'DELETE' }).then(() => { refresh(); toast.success('Removed'); }).catch(toast.error)}>Remove</Button></div> },
      ]} /></div>
      {edit && (
        <Modal open onClose={() => setEdit(null)} title={edit._id ? 'Monthly bill' : 'Add a monthly bill'} footer={<Button onClick={save}>Save</Button>}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Category"><Input value={edit.category} onChange={(e) => setEdit({ ...edit, category: e.target.value })} placeholder="e.g. Rent" /></Field>
            <Field label="Amount"><MoneyInput value={edit.amountCents} onChange={(v) => setEdit({ ...edit, amountCents: v })} /></Field>
            <Field label="Payee"><Input value={edit.payee ?? ''} onChange={(e) => setEdit({ ...edit, payee: e.target.value })} /></Field>
            <Field label="Day of the month" hint="1 to 28"><Input type="number" min={1} max={28} value={edit.dayOfMonth} onChange={(e) => setEdit({ ...edit, dayOfMonth: e.target.value })} /></Field>
            <Field label="Paid with"><Select value={edit.method} onChange={(e) => setEdit({ ...edit, method: e.target.value })} options={['cash', 'mpesa', 'bank', 'card', 'other'].map((x) => ({ value: x, label: x }))} /></Field>
            {accounts.length > 0 && <Field label="From which account"><Select value={edit.bankAccountId ?? ''} onChange={(e) => setEdit({ ...edit, bankAccountId: e.target.value })} placeholder="Not set" options={accounts.map((a) => ({ value: a._id, label: a.name }))} /></Field>}
            {edit._id && <div className="sm:col-span-2"><Checkbox label="Record it every month" checked={edit.active !== false} onChange={(v) => setEdit({ ...edit, active: v })} /></div>}
          </div>
        </Modal>
      )}
    </div>
  );
}

export function PromotionsPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const list = useQuery({ queryKey: ['promotions'], queryFn: () => api<{ data: any[] }>('/promotions').then((r) => r.data) });
  const [open, setOpen] = useState(false);
  const [f, setF] = useState<any>({ name: '', kind: 'percent', percent: '10', price: null, couponCode: '', startsAt: '', endsAt: '', products: [] as any[] });
  const [error, setError] = useState<unknown>(null);
  return (
    <div>
      <PageHeader title="Promotions & coupons" actions={<Button onClick={() => setOpen(true)}><Icon name="plus" className="h-4 w-4" />New promotion</Button>} />
      <div className="card"><DataTable rows={list.data} loading={list.isLoading} error={list.error} columns={[
        { key: 'n', header: 'Name', render: (r: any) => r.name }, { key: 'k', header: 'Offer', render: (r: any) => (r.kind === 'percent' ? `${r.value / 100}% off` : `Price ${money(r.value)}`) },
        { key: 'c', header: 'Coupon', render: (r: any) => r.couponCode ?? '—' }, { key: 'u', header: 'Uses', render: (r: any) => r.uses }, { key: 'w', header: 'Window', render: (r: any) => `${r.startsAt ? new Date(r.startsAt).toLocaleDateString() : '…'} – ${r.endsAt ? new Date(r.endsAt).toLocaleDateString() : '…'}` },
        { key: 'a', header: 'Active', render: (r: any) => <Button size="sm" variant="secondary" onClick={() => api(`/promotions/${r._id}`, { method: 'PATCH', body: { active: !r.active } }).then(() => qc.invalidateQueries({ queryKey: ['promotions'] }))}>{r.active ? 'Active' : 'Paused'}</Button> },
      ]} /></div>
      <Modal open={open} onClose={() => setOpen(false)} title="New promotion" size="lg" footer={<Button onClick={async () => {
        try { await api('/promotions', { body: { name: f.name, kind: f.kind, value: f.kind === 'percent' ? Math.round(Number(f.percent) * 100) : f.price, couponCode: f.couponCode || undefined, startsAt: f.startsAt || undefined, endsAt: f.endsAt || undefined, productIds: f.products.map((p: any) => p._id) } }); setOpen(false); qc.invalidateQueries({ queryKey: ['promotions'] }); toast.success('Promotion created'); } catch (e) { setError(e); }
      }}>Save</Button>}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name"><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
          <Field label="Type"><Select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })} options={[{ value: 'percent', label: 'Percentage off' }, { value: 'fixed_price', label: 'Special price' }]} /></Field>
          {f.kind === 'percent' ? <Field label="Percent off"><Input value={f.percent} onChange={(e) => setF({ ...f, percent: e.target.value })} /></Field> : <Field label="Special price (per base unit)"><MoneyInput value={f.price} onChange={(v) => setF({ ...f, price: v })} /></Field>}
          <Field label="Coupon code (optional)"><Input value={f.couponCode} onChange={(e) => setF({ ...f, couponCode: e.target.value.toUpperCase() })} /></Field>
          <Field label="Starts"><Input type="date" value={f.startsAt} onChange={(e) => setF({ ...f, startsAt: e.target.value })} /></Field>
          <Field label="Ends"><Input type="date" value={f.endsAt} onChange={(e) => setF({ ...f, endsAt: e.target.value })} /></Field>
        </div>
        <div className="mt-3"><ProductPicker onPick={(p) => setF({ ...f, products: [...f.products, p] })} /><div className="mt-2 flex flex-wrap gap-1">{f.products.map((p: any) => <Badge key={p._id}>{p.name}</Badge>)}</div></div>
        <ErrorBox error={error} />
      </Modal>
    </div>
  );
}

export function RepairsPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const list = useList(['repairs'], '/repairs', { limit: 50 });
  const [open, setOpen] = useState(false);
  const [f, setF] = useState<any>({ customerName: '', customerPhone: '', itemDescription: '', serial: '', fault: '' });
  const [error, setError] = useState<unknown>(null);
  return (
    <div>
      <PageHeader title="Repairs" actions={<Button onClick={() => setOpen(true)}><Icon name="plus" className="h-4 w-4" />Book in repair</Button>} />
      <div className="card"><DataTable rows={list.data?.data} loading={list.isLoading} error={list.error} columns={[
        { key: 'n', header: 'Job', render: (r: any) => r.number }, { key: 'c', header: 'Customer', render: (r: any) => `${r.customerName ?? ''} ${r.customerPhone ?? ''}` }, { key: 'i', header: 'Item', render: (r: any) => <div>{r.itemDescription}<div className="text-xs text-ink-500">{r.serial}</div></div> },
        { key: 'w', header: 'Warranty', render: (r: any) => (r.underWarranty ? <Badge tone="green">in warranty</Badge> : '—') }, { key: 's', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
        { key: 'a', header: '', render: (r: any) => <Select className="w-40" value={r.status} onChange={(e) => api(`/repairs/${r._id}`, { method: 'PATCH', body: { status: e.target.value } }).then(() => qc.invalidateQueries({ queryKey: ['repairs'] })).catch(toast.error)} options={['received', 'diagnosing', 'awaiting_parts', 'repairing', 'ready', 'collected', 'cancelled'].map((x) => ({ value: x, label: x.replace('_', ' ') }))} /> },
      ]} /></div>
      <Modal open={open} onClose={() => setOpen(false)} title="Book in repair" footer={<Button onClick={async () => { try { await api('/repairs', { body: Object.fromEntries(Object.entries(f).filter(([, v]) => v)) }); setOpen(false); qc.invalidateQueries({ queryKey: ['repairs'] }); } catch (e) { setError(e); } }}>Save</Button>}>
        <div className="grid gap-3 sm:grid-cols-2">{[['customerName', 'Customer name'], ['customerPhone', 'Phone'], ['itemDescription', 'Item'], ['serial', 'Serial / IMEI'], ['fault', 'Reported fault']].map(([k, l]) => <Field key={k} label={l}><Input value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} /></Field>)}</div>
        <ErrorBox error={error} />
      </Modal>
    </div>
  );
}

export function MpesaPage() {
  const toast = useToast();
  const [q, setQ] = useState('');
  const list = useList(['intents'], '/payments/intents', { q: q || undefined, provider: 'mpesa', limit: 50 });
  const rec = useQuery({ queryKey: ['mpesa-rec'], queryFn: () => api<{ data: any }>('/payments/mpesa/reconciliation').then((r) => r.data) });
  return (
    <div>
      <PageHeader title="M-Pesa" subtitle="Payments are only marked successful after Safaricom confirms them" />
      {rec.data && (
        <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
          {rec.data.summary.map((s: any) => <Stat key={s._id} label={s._id} value={money(s.amountCents)} hint={`${s.count} ${s.count === 1 ? "payment" : "payments"} · ${money(s.allocatedCents)} used`} />)}
          <Stat label="Received, not yet applied" value={money(rec.data.unallocated.reduce((a: number, i: any) => a + i.paidAmountCents - i.allocatedCents, 0))} tone={rec.data.unallocated.length ? 'red' : undefined} hint={`${rec.data.unallocated.length} ${rec.data.unallocated.length === 1 ? "payment needs" : "payments need"} allocation`} />
        </div>
      )}
      <div className="card">
        <div className="border-b border-ink-100 p-3 dark:border-ink-800"><Input className="max-w-xs" placeholder="Receipt number or phone" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        <DataTable rows={list.data?.data} loading={list.isLoading} error={list.error} columns={[
          { key: 'd', header: 'Time', render: (r: any) => dateTime(r.createdAt) }, { key: 's', header: 'Source', render: (r: any) => (r.source === 'stk' ? 'STK push' : 'Paybill/Till') },
          { key: 'p', header: 'Payer', render: (r: any) => `${r.payerName ?? ''} ${r.phone ?? ''}` }, { key: 'r', header: 'Receipt', render: (r: any) => r.receiptNumber ?? '—' },
          { key: 'a', header: 'Amount', className: 'num', render: (r: any) => money(r.paidAmountCents ?? r.amountCents) }, { key: 'st', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
          { key: 'al', header: 'Applied to', render: (r: any) => r.allocatedTo?.number ?? (r.status === 'succeeded' ? <Badge tone="amber">unallocated</Badge> : '') },
          { key: 'x', header: '', render: (r: any) => (r.status === 'pending' ? <Button size="sm" variant="secondary" onClick={() => api(`/payments/intents/${r.id}/query`, { body: {} }).then(() => list.refetch()).catch(toast.error)}>Check</Button> : null) },
        ]} />
      </div>
      <SafaricomLog />
    </div>
  );
}

const EVENT_OUTCOMES: Record<string, { label: string; tone: 'green' | 'amber' | 'red' | 'gray' }> = {
  matched_expected: { label: 'Matched to the till', tone: 'green' },
  matched_expected_later: { label: 'Matched to the till', tone: 'green' },
  recorded: { label: 'Received, not matched (use it at the till)', tone: 'amber' },
  duplicate: { label: 'Already recorded', tone: 'gray' },
  unknown_shortcode: { label: 'Unknown Till/Paybill number: check the M-Pesa settings', tone: 'red' },
  malformed: { label: 'Unreadable message', tone: 'red' },
};

/** What Safaricom actually sent (C2B confirmations, STK results): shows whether confirmations arrive at all. */
function SafaricomLog() {
  const q = useQuery({ queryKey: ['mpesa-events'], queryFn: () => api<{ data: any[] }>('/payments/mpesa/events', { query: { limit: 30 } }).then((r) => r.data), refetchInterval: 15_000 });
  return (
    <Card title="Messages from Safaricom" className="mt-4">
      <p className="mb-2 text-sm text-ink-500">Every payment confirmation Safaricom sent to this server. If a customer paid the Till and nothing shows here, Safaricom is not sending confirmations: register the C2B URLs again (Settings → Integrations) for the store number of the Till.</p>
      <DataTable rows={q.data} loading={q.isLoading} error={q.error} empty="Nothing received from Safaricom yet" columns={[
        { key: 't', header: 'Time', render: (r: any) => dateTime(r.at) },
        { key: 'k', header: 'Message', render: (r: any) => ({ c2b_confirmation: 'Paybill/Till payment', c2b_validation: 'Validation', stk_callback: 'Prompt result', stk_query: 'Prompt status' } as Record<string, string>)[r.kind] ?? r.kind },
        { key: 'n', header: 'Till/Paybill', render: (r: any) => r.payload?.BusinessShortCode ?? '' },
        { key: 'r', header: 'Receipt', render: (r: any) => r.payload?.TransID ?? '' },
        { key: 'a', header: 'Amount', className: 'num', render: (r: any) => (r.payload?.TransAmount ? money(Math.round(Number(r.payload.TransAmount) * 100)) : '') },
        { key: 'o', header: 'Result', render: (r: any) => { const o = EVENT_OUTCOMES[r.outcome ?? '']; return o ? <Badge tone={o.tone}>{o.label}</Badge> : <span className="text-xs text-ink-500">{r.outcome ?? ''}</span>; } },
      ]} />
    </Card>
  );
}

export function OnlinePaymentsPage() {
  const toast = useToast();
  const [q, setQ] = useState('');
  const list = useList(['gateway-intents'], '/payments/intents', { q: q || undefined, provider: 'gateway', limit: 50 });
  const rec = useQuery({ queryKey: ['gateway-rec'], queryFn: () => api<{ data: any }>('/payments/online/reconciliation').then((r) => r.data) });
  const byProvider = new Map<string, { count: number; amountCents: number; allocatedCents: number }>();
  for (const s of rec.data?.summary ?? []) {
    if (s._id.status !== 'succeeded') continue;
    const cur = byProvider.get(s._id.provider) ?? { count: 0, amountCents: 0, allocatedCents: 0 };
    byProvider.set(s._id.provider, { count: cur.count + s.count, amountCents: cur.amountCents + s.amountCents, allocatedCents: cur.allocatedCents + s.allocatedCents });
  }
  return (
    <div>
      <PageHeader title="Online payments" subtitle="Paystack, Flutterwave, pawaPay, Airtel Money and other gateways. A payment counts only after the provider's API confirms it." />
      {rec.data && (
        <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
          {[...byProvider].map(([p, v]) => <Stat key={p} label={paymentLabel('gateway', p)} value={money(v.amountCents)} hint={`${v.count} confirmed · ${money(v.allocatedCents)} used`} />)}
          <Stat label="Received, not yet applied" value={money(rec.data.unallocated.reduce((a: number, i: any) => a + i.paidAmountCents - i.allocatedCents, 0))} tone={rec.data.unallocated.length ? 'red' : undefined} hint={`${rec.data.unallocated.length} unallocated · ${rec.data.lateConfirmations.length} late`} />
        </div>
      )}
      <div className="card">
        <div className="border-b border-ink-100 p-3 dark:border-ink-800"><Input className="max-w-xs" placeholder="Receipt, reference or phone" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        <DataTable rows={list.data?.data} loading={list.isLoading} error={list.error} empty="No gateway payments yet" columns={[
          { key: 'd', header: 'Time', render: (r: any) => dateTime(r.createdAt) },
          { key: 'g', header: 'Gateway', render: (r: any) => paymentLabel('gateway', r.provider) },
          { key: 's', header: 'Type', render: (r: any) => (r.source === 'link' ? 'Payment link' : 'Phone prompt') },
          { key: 'p', header: 'Payer', render: (r: any) => `${r.payerName ?? ''} ${r.phone ?? ''}` },
          { key: 'r', header: 'Receipt', render: (r: any) => r.receiptNumber ?? <span className="text-xs text-ink-500">{r.reference}</span> },
          { key: 'a', header: 'Amount', className: 'num', render: (r: any) => `${r.currency ?? ''} ${money(r.paidAmountCents ?? r.amountCents)}` },
          { key: 'st', header: 'Status', render: (r: any) => <span title={r.resultDesc ?? ''}><StatusBadge status={r.status} /></span> },
          { key: 'al', header: 'Applied to', render: (r: any) => r.allocatedTo?.number ?? (r.status === 'succeeded' ? <Badge tone="amber">unallocated</Badge> : '') },
          { key: 'x', header: '', render: (r: any) => (r.status === 'pending' ? <Button size="sm" variant="secondary" onClick={() => api(`/payments/intents/${r.id}/query`, { body: {} }).then(() => list.refetch()).catch(toast.error)}>Check</Button> : null) },
        ]} />
      </div>
    </div>
  );
}

export function AuditPage() {
  const [page, setPage] = useState(1);
  const [action, setAction] = useState('');
  const list = useList(['audit'], '/audit', { page, action: action || undefined, limit: 50 });
  return (
    <div>
      <PageHeader title="Audit trail" subtitle="Security and business events. Entries cannot be edited." />
      <div className="card">
        <div className="border-b border-ink-100 p-3 dark:border-ink-800"><Input className="max-w-xs" placeholder="Filter by action (e.g. sale, auth, support)" value={action} onChange={(e) => setAction(e.target.value)} /></div>
        <DataTable rows={list.data?.data} loading={list.isLoading} error={list.error} page={page} total={list.data?.total} limit={50} onPage={setPage} columns={[
          { key: 't', header: 'Time', render: (r: any) => dateTime(r.at) }, { key: 'a', header: 'Action', render: (r: any) => <code className="text-xs">{r.action}</code> },
          { key: 'u', header: 'By', render: (r: any) => r.actor?.name ?? r.actor?.kind }, { key: 'e', header: 'Record', render: (r: any) => (r.entity ? `${r.entity}` : '') },
          { key: 'd', header: 'Details', render: (r: any) => <span className="line-clamp-2 text-xs text-ink-500">{r.details ? JSON.stringify(r.details) : ''}</span> }, { key: 'ip', header: 'IP', render: (r: any) => r.ip ?? '' },
        ]} />
      </div>
    </div>
  );
}

export { useLocations };
