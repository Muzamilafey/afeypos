import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { api, newRequestId } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useList, useLocations } from '../../lib/hooks';
import { dateTime, money, paymentLabel, qty, receiptNumber, todayLocal } from '../../lib/format';
import { DataTable } from '../../components/DataTable';
import { ReturnWizard } from './Returns';
import { printHtml, printReceipt } from '../../lib/printing';
import { OverrideModal } from '../POS';
import { Icon } from '../../components/icons';
import { CashCount, cashCountTotal, type CashCounts } from '../../components/CashCount';
import { EmailDocButton, PdfButton } from '../../components/DocumentActions';
import { Button, Card, ErrorBox, Field, Input, Loading, Modal, PageHeader, Select, StatusBadge, useConfirm, useToast } from '../../components/ui';

export function SalesPage() {
  const nav = useNavigate();
  const { can } = useAuth();
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(25);
  const [q, setQ] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [rangeMode, setRangeMode] = useState<'all' | 'today' | 'yesterday' | 'week' | 'month' | 'year' | 'custom'>('all');
  const [cashierId, setCashierId] = useState('');
  const cashiers = useQuery({ queryKey: ['sales-cashiers'], queryFn: () => api<{ data: { id: string; name: string }[] }>('/sales/cashiers').then((r) => r.data), enabled: can('sales.read.all') });
  const list = useList(['sales', cashierId], '/sales', { page, q: q || undefined, from: from || undefined, to: to || undefined, cashierId: cashierId || undefined, limit });
  const today = todayLocal();
  const setPeriod = (mode: 'today' | 'yesterday' | 'week' | 'month' | 'year') => {
    const asDate = (day: string) => new Date(`${day}T00:00:00.000Z`);
    const asDay = (date: Date) => date.toISOString().slice(0, 10);
    const move = (day: string, days: number) => { const date = asDate(day); date.setUTCDate(date.getUTCDate() + days); return asDay(date); };
    let start = today;
    let end = today;
    if (mode === 'yesterday') start = end = move(today, -1);
    if (mode === 'week') start = move(today, -((asDate(today).getUTCDay() + 6) % 7));
    if (mode === 'month') start = `${today.slice(0, 7)}-01`;
    if (mode === 'year') start = `${today.slice(0, 4)}-01-01`;
    setRangeMode(mode);
    setFrom(start);
    setTo(end);
    setPage(1);
  };
  const summary = (list.data as typeof list.data & { summary?: { receiptCount: number; totalCents: number; cashCents: number; mpesaCents: number; otherCents: number } } | undefined)?.summary;
  return (
    <div>
      <PageHeader title="Sales history" subtitle="Search by receipt number, M-Pesa reference or serial number" />
      <div className="card">
        <div className="flex flex-wrap gap-2 border-b border-ink-100 p-3 dark:border-ink-800">
          <Input className="max-w-xs" placeholder="Search" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} />
          <div className="flex flex-wrap gap-1" role="group" aria-label="Sales date range">
            <Button size="sm" variant={rangeMode === 'all' ? 'primary' : 'ghost'} aria-pressed={rangeMode === 'all'} onClick={() => { setRangeMode('all'); setFrom(''); setTo(''); setPage(1); }}>All dates</Button>
            <Button size="sm" variant={rangeMode === 'today' ? 'primary' : 'ghost'} aria-pressed={rangeMode === 'today'} onClick={() => setPeriod('today')}>Today</Button>
            <Button size="sm" variant={rangeMode === 'yesterday' ? 'primary' : 'ghost'} aria-pressed={rangeMode === 'yesterday'} onClick={() => setPeriod('yesterday')}>Yesterday</Button>
            <Button size="sm" variant={rangeMode === 'week' ? 'primary' : 'ghost'} aria-pressed={rangeMode === 'week'} onClick={() => setPeriod('week')}>This week</Button>
            <Button size="sm" variant={rangeMode === 'month' ? 'primary' : 'ghost'} aria-pressed={rangeMode === 'month'} onClick={() => setPeriod('month')}>This month</Button>
            <Button size="sm" variant={rangeMode === 'year' ? 'primary' : 'ghost'} aria-pressed={rangeMode === 'year'} onClick={() => setPeriod('year')}>This year</Button>
            <Button size="sm" variant={rangeMode === 'custom' ? 'primary' : 'ghost'} aria-pressed={rangeMode === 'custom'} onClick={() => { setRangeMode('custom'); setFrom(from || todayLocal()); setTo(to || from || todayLocal()); setPage(1); }}>Choose dates</Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2 text-sm text-ink-500">From <Input type="date" className="max-w-[180px]" value={from} max={to || undefined} onChange={(e) => { setRangeMode('custom'); setFrom(e.target.value); if (e.target.value && to && e.target.value > to) setTo(e.target.value); setPage(1); }} aria-label="From date" /></label>
            <span className="text-sm text-ink-500">to</span>
            <label className="flex items-center gap-2 text-sm text-ink-500">To <Input type="date" className="max-w-[180px]" value={to} min={from || undefined} onChange={(e) => { setRangeMode('custom'); setTo(e.target.value); if (e.target.value && from && e.target.value < from) setFrom(e.target.value); setPage(1); }} aria-label="To date" /></label>
          </div>
          {can('sales.read.all') && <Select className="min-w-48" aria-label="Filter by cashier" value={cashierId} onChange={(e) => { setCashierId(e.target.value); setPage(1); }} options={[{ value: '', label: 'All cashiers' }, ...(cashiers.data ?? []).map((cashier) => ({ value: cashier.id, label: cashier.name }))]} />}
          <Select className="w-36" aria-label="Records per page" value={String(limit)} onChange={(e) => { setLimit(Number(e.target.value)); setPage(1); }} options={[25, 50, 100, 250].map((n) => ({ value: String(n), label: `${n} per page` }))} />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-ink-100 bg-ink-50/60 px-4 py-3 dark:border-ink-800 dark:bg-ink-900/30" aria-live="polite">
          <div className="text-xs text-ink-500">{rangeMode === 'all' ? 'All dates' : rangeMode === 'today' ? `Today · ${from}` : rangeMode === 'yesterday' ? `Yesterday · ${from}` : `${from || 'Choose start'} to ${to || 'Choose end'}`}</div>
          <div className="flex items-baseline gap-5 text-sm"><span><span className="text-ink-500">Receipts </span><strong>{list.isLoading ? '—' : (list.data as any)?.summary?.receiptCount ?? 0}</strong></span><span><span className="text-ink-500">Sales total </span><strong className="text-base">{list.isLoading ? '—' : money((list.data as any)?.summary?.totalCents ?? 0)}</strong></span></div>
        </div>
        <div className="grid grid-cols-1 gap-2 border-b border-ink-100 bg-ink-50/60 px-4 pb-3 dark:border-ink-800 dark:bg-ink-900/30 sm:grid-cols-3" aria-live="polite">
          <div className="rounded-md border border-ink-100 bg-white px-3 py-2 dark:border-ink-800 dark:bg-ink-950"><div className="text-xs text-ink-500">Cash</div><strong>{list.isLoading ? '—' : money(summary?.cashCents ?? 0)}</strong></div>
          <div className="rounded-md border border-ink-100 bg-white px-3 py-2 dark:border-ink-800 dark:bg-ink-950"><div className="text-xs text-ink-500">M-Pesa</div><strong>{list.isLoading ? '—' : money(summary?.mpesaCents ?? 0)}</strong></div>
          <div className="rounded-md border border-ink-100 bg-white px-3 py-2 dark:border-ink-800 dark:bg-ink-950"><div className="text-xs text-ink-500">Other payments</div><strong>{list.isLoading ? '—' : money(summary?.otherCents ?? 0)}</strong></div>
        </div>
        <DataTable rows={list.data?.data} loading={list.isLoading} error={list.error} page={page} total={list.data?.total} limit={limit} onPage={setPage} onRowClick={(r: any) => nav(`/sales/${r._id}`)}
          columns={[
            { key: 'n', header: 'Receipt', render: (r: any) => <div><span className="font-medium">{receiptNumber(r.number)}</span>{r.syncOriginalNumber && <div className="text-xs text-ink-500">Original: {receiptNumber(r.syncOriginalNumber)}</div>}</div> },
            { key: 'd', header: 'Date', render: (r: any) => dateTime(r.completedAt) },
            { key: 'c', header: 'Cashier', render: (r: any) => r.cashierName ?? 'Unknown cashier' },
            { key: 'i', header: 'Items', render: (r: any) => r.lines.length },
            { key: 'p', header: 'Paid by', render: (r: any) => r.payments.map((p: any) => paymentLabel(p.method, p.provider)).join(', ') || '—' },
            { key: 't', header: 'Total', className: 'num', render: (r: any) => money(r.totalCents) },
            { key: 's', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
          ]} />
      </div>
    </div>
  );
}

export function SaleDetailPage() {
  const { id } = useParams();
  const { can } = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const q = useQuery({ queryKey: ['sale', id], queryFn: () => api<{ data: any }>(`/sales/${id}`).then((r) => r.data) });
  const [returning, setReturning] = useState(false);
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorBox error={q.error} />;
  const s = q.data;
  const voidSale = async () => {
    const ok = await confirm({ title: `Void receipt ${receiptNumber(s.number)}?`, message: 'All items are returned to stock, cash is reversed and M-Pesa payments are released for re-use. This cannot be undone.', confirmLabel: 'Void sale', danger: true });
    if (!ok) return;
    try {
      await api(`/sales/${s._id}/void`, { body: { clientRequestId: newRequestId(), reason: 'Voided from sales history' } });
      toast.success('Sale voided');
      qc.invalidateQueries({ queryKey: ['sale', id] });
    } catch (e) { toast.error(e); }
  };
  return (
    <div>
      <PageHeader title={`Sale ${receiptNumber(s.number)}`} subtitle={`${dateTime(s.completedAt)}${s.syncOriginalNumber ? ` · original receipt ${receiptNumber(s.syncOriginalNumber)}` : ''}`} actions={<>
        <Button variant="secondary" onClick={() => printReceipt(s._id, { reprint: true }).then((how) => how === 'printer' && toast.success('Receipt printed')).catch(toast.error)}>Reprint</Button>
        <PdfButton kind="invoice" id={s._id} label="Invoice PDF" size="md" />
        <EmailDocButton kind="invoice" id={s._id} defaultTo={s.customer?.email} what="Invoice" label="Email invoice" size="md" />
        {(can('sales.return') || can('sales.create')) && s.status !== 'voided' && s.status !== 'returned' && <Button variant="secondary" onClick={() => setReturning(true)}>Return items</Button>}
        {can('sales.void') && s.status === 'completed' && <Button variant="danger" onClick={voidSale}>Void</Button>}
      </>} />
      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Items" className="lg:col-span-2">
          <table className="min-w-full text-sm"><thead><tr><th className="th">Item</th><th className="th num">Qty</th><th className="th num">Price</th><th className="th num">Total</th></tr></thead>
            <tbody>{s.lines.map((l: any) => <tr key={l._id}><td className="td">{l.name}{l.serials?.length ? <div className="text-xs text-ink-500">S/N {l.serials.join(', ')}</div> : null}{l.returnedQty ? <div className="text-xs text-red-600">{qty(l.returnedQty)} returned</div> : null}</td><td className="td num">{qty(l.qty)} {l.unitCode}</td><td className="td num">{money(l.unitPriceCents)}</td><td className="td num">{money(l.totalCents)}</td></tr>)}</tbody>
          </table>
        </Card>
        <Card title="Summary">
          <dl className="space-y-1 text-sm">
            <div className="flex justify-between"><dt>Status</dt><dd><StatusBadge status={s.status} /></dd></div>
            <div className="flex justify-between"><dt>Customer</dt><dd>{s.customer?.name ?? 'Walk-in'}</dd></div>
            <div className="flex justify-between"><dt>Discounts</dt><dd>{money(s.discountCents)}</dd></div>
            <div className="flex justify-between"><dt>Tax</dt><dd>{money(s.taxCents)}</dd></div>
            <div className="flex justify-between font-semibold"><dt>Total</dt><dd>{money(s.totalCents)}</dd></div>
            {s.payments.map((p: any, i: number) => <div key={i} className="flex justify-between text-ink-600"><dt>{paymentLabel(p.method, p.provider)} {p.reference}</dt><dd>{money(p.amountCents)}</dd></div>)}
            {s.refundedCents > 0 && <div className="flex justify-between text-red-600"><dt>Refunded</dt><dd>{money(s.refundedCents)}</dd></div>}
            {s.overrides?.length > 0 && <div className="pt-2 text-xs text-amber-700">Supervisor approved: {s.overrides.map((o: any) => o.action).join('; ')}</div>}
          </dl>
        </Card>
        {s.returns?.length > 0 && <Card title="Returns" className="lg:col-span-3"><ul className="text-sm">{s.returns.map((r: any) => <li key={r._id}>{r.number} · {dateTime(r.createdAt)} · {money(r.refundCents)} via {r.refundMethod} · {r.reason}</li>)}</ul></Card>}
      </div>
      {returning && <ReturnWizard sale={s} onClose={() => setReturning(false)} onDone={() => { setReturning(false); qc.invalidateQueries({ queryKey: ['sale', id] }); }} />}
    </div>
  );
}

export function ShiftsPage() {
  const { can } = useAuth();
  const locs = useLocations();
  const qc = useQueryClient();
  const toast = useToast();
  const list = useList(['shifts'], '/shifts', { limit: 50 });
  const [selected, setSelected] = useState<any>(null);
  const overdueOpenCount = (list.data as { overdueOpenCount?: number } | undefined)?.overdueOpenCount ?? 0;
  const tillName = (id: string) => locs.data?.tills.find((t) => t._id === id)?.name ?? '—';
  return (
    <div>
      <PageHeader title="Shifts & tills" subtitle={can('shifts.manage') ? 'All shifts' : 'Your shifts'} />
      {overdueOpenCount > 0 && <div role="alert" className="mb-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm font-medium text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">{overdueOpenCount} {overdueOpenCount === 1 ? 'shift is' : 'shifts are'} still open from a previous business day. Review and close them.</div>}
      <div className="card">
        <DataTable rows={list.data?.data} loading={list.isLoading} error={list.error} onRowClick={setSelected}
          columns={[
            { key: 'n', header: 'Shift', render: (r: any) => <div><div>{r.number}</div>{r.overdueOpen && <div className="mt-0.5 text-xs font-semibold text-amber-700 dark:text-amber-300">Not closed on opening day</div>}</div> },
            { key: 't', header: 'Till', render: (r: any) => tillName(r.tillId) },
            { key: 'o', header: 'Opened', render: (r: any) => dateTime(r.openedAt) },
            { key: 'by', header: 'Opened by', render: (r: any) => r.openedByName ?? 'Unknown user' },
            { key: 'c', header: 'Closed', render: (r: any) => dateTime(r.closedAt) },
            { key: 'e', header: 'Expected cash', className: 'num', render: (r: any) => (r.expectedCashCents !== undefined ? money(r.expectedCashCents) : '—') },
            { key: 'v', header: 'Variance', className: 'num', render: (r: any) => (r.varianceCents !== undefined ? <span className={r.varianceCents < 0 ? 'text-red-600' : r.varianceCents > 0 ? 'text-amber-600' : ''}>{money(r.varianceCents)}</span> : '—') },
            { key: 's', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
          ]} />
      </div>
      {selected && <ShiftModal shift={selected} onClose={() => setSelected(null)} onChanged={() => { qc.invalidateQueries({ queryKey: ['shifts'] }); qc.invalidateQueries({ queryKey: ['shift'] }); toast.success('Saved'); }} />}
    </div>
  );
}

function ShiftModal({ shift, onClose, onChanged }: { shift: any; onClose: () => void; onChanged: () => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const summary = useQuery({ queryKey: ['shift-summary', shift._id], queryFn: () => api<{ data: any }>(`/shifts/${shift._id}/summary`).then((r) => r.data) });
  const { me } = useAuth();
  const [counts, setCounts] = useState<CashCounts>({});
  const countedCents = cashCountTotal(counts, me?.tenant.settings?.currency);
  const [cash, setCash] = useState({ type: 'cash_out', amount: '', reason: '' });
  const [error, setError] = useState<unknown>(null);
  const [approval, setApproval] = useState<{ permission: string; message: string } | null>(null);
  const s = summary.data;
  // Blind close (Checkout rules): the cashier counts without seeing the expected cash or the variance.
  const blind = Boolean(s?.blind);
  const close = async (overrideToken?: string) => {
    setError(null);
    try {
      await api(`/shifts/${shift._id}/close`, { body: { countedCashCents: countedCents, denominations: counts, overrideToken } });
      onChanged(); onClose();
    } catch (e: any) {
      if (e?.code === 'OVERRIDE_REQUIRED') setApproval({ permission: e.details?.permission ?? 'shifts.manage', message: e.message });
      else setError(e);
    }
  };
  return (
    <Modal open onClose={onClose} title={`Shift ${shift.number}`} size="lg">
      {!s ? <Loading /> : (
        <div className="space-y-4 text-sm">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div><div className="label">Opened by</div>{shift.openedByName ?? 'Unknown user'}</div>
            <div><div className="label">Opened</div>{dateTime(shift.openedAt)}</div>
            {shift.closedAt && <div><div className="label">Closed</div>{dateTime(shift.closedAt)}</div>}
          </div>
          {shift.overdueOpen && <p role="alert" className="rounded-md bg-amber-50 px-3 py-2 font-semibold text-amber-800 dark:bg-amber-950/40 dark:text-amber-200">This shift stayed open past its opening business day. Review the activity and close it.</p>}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div><div className="label">Sales</div>{s.sales.count} · {money(s.sales.totalCents)}</div>
            <div><div className="label">Expected cash</div><span className="text-lg font-semibold">{blind ? 'Hidden (blind count)' : money(s.expectedCashCents)}</span></div>
            <div><div className="label">Voids</div>{s.voids.count} · {money(s.voids.totalCents)}</div>
            <div><div className="label">Discounts</div>{money(s.sales.discountCents)}</div>
          </div>
          <div><div className="label">By payment method</div>{Object.entries(s.paymentsByMethod).map(([k, v]: any) => <div key={k} className="flex justify-between"><span>{paymentLabel(k)}</span><span>{money(v.totalCents)}</span></div>)}</div>
          {!!s.refunds?.length && <div><div className="label">Refunds</div>{s.refunds.map((refund: any) => <div key={refund._id ?? 'refund'} className="flex justify-between"><span>{paymentLabel(refund._id ?? 'other')}</span><span>{money(refund.total)}</span></div>)}</div>}
          <div>
            <div className="label mb-2">Products sold</div>
            {!s.products?.length ? <p className="text-ink-500">No product lines were recorded for this shift.</p> : <div className="max-h-72 overflow-auto rounded-md border border-ink-100 dark:border-ink-800"><table className="w-full min-w-[680px] text-left text-xs"><thead className="sticky top-0 bg-ink-50 dark:bg-ink-900"><tr><th className="p-2">Product</th><th className="p-2">Unit</th><th className="p-2 text-right">Qty</th><th className="p-2 text-right">Unit price</th><th className="p-2 text-right">Discount</th><th className="p-2 text-right">Tax</th><th className="p-2 text-right">Total</th></tr></thead><tbody>{s.products.map((product: any, i: number) => <tr key={`${product.productId ?? product.name}-${product.unitCode}-${product.unitPriceCents}-${i}`} className="border-t border-ink-100 dark:border-ink-800"><td className="p-2"><div className="font-medium">{product.name ?? 'Product'}</div>{product.sku && <div className="text-ink-500">{product.sku}</div>}</td><td className="p-2">{product.unitCode ?? '—'}</td><td className="p-2 text-right tabular-nums">{qty(product.qty)}</td><td className="p-2 text-right tabular-nums">{money(product.unitPriceCents)}</td><td className="p-2 text-right tabular-nums">{money(product.discountCents)}</td><td className="p-2 text-right tabular-nums">{money(product.taxCents)}</td><td className="p-2 text-right font-semibold tabular-nums">{money(product.totalCents)}</td></tr>)}</tbody></table></div>}
          </div>
          {s.pickupDue && <p role="alert" className="rounded-md bg-amber-50 px-3 py-2 font-semibold text-amber-800 dark:bg-amber-950/40 dark:text-amber-200">Too much cash in the drawer: hand cash over to a supervisor (cash pickup).</p>}
          {!blind && <div><div className="label">Cash movements</div>{Object.entries(s.cashMovements ?? {}).map(([k, v]: any) => <div key={k} className="flex justify-between"><span>{k.replace('_', ' ')}</span><span>{money(v.totalCents)}</span></div>)}</div>}
          {shift.status === 'open' && (
            <>
              {can('cash.movement') && (
                <div className="flex flex-wrap items-end gap-2 rounded-lg bg-ink-50 p-3 dark:bg-ink-800/50">
                  <Field label="Cash"><Select value={cash.type} onChange={(e) => setCash({ ...cash, type: e.target.value })} options={[{ value: 'cash_out', label: 'Cash out' }, { value: 'cash_in', label: 'Cash in' }]} /></Field>
                  <Field label="Amount"><Input inputMode="decimal" value={cash.amount} onChange={(e) => setCash({ ...cash, amount: e.target.value })} /></Field>
                  <Field label="Reason"><Input value={cash.reason} onChange={(e) => setCash({ ...cash, reason: e.target.value })} /></Field>
                  <Button variant="secondary" onClick={async () => { try { await api(`/shifts/${shift._id}/cash`, { body: { type: cash.type, amountCents: Math.round(Number(cash.amount) * 100), reason: cash.reason } }); setCash({ ...cash, amount: '', reason: '' }); summary.refetch(); } catch (e) { setError(e); } }}>Record</Button>
                </div>
              )}
              <div className="space-y-3 border-t border-ink-100 pt-3 dark:border-ink-800">
                <CashCount counts={counts} onChange={setCounts} label="Counted cash" />
                {countedCents > 0 && !blind && <p>Difference: <strong>{money(countedCents - s.expectedCashCents)}</strong></p>}
                <Button onClick={() => close()}>Close shift · {money(countedCents)}</Button>
              </div>
            </>
          )}
          <div className="flex flex-wrap gap-2"><Button size="sm" variant="secondary" onClick={() => printHtml(`/shifts/${shift._id}/detail-report`).catch(toast.error)}><Icon name="printer" className="h-3.5 w-3.5" />Print shift details</Button><Button size="sm" variant="secondary" onClick={() => printHtml(`/shifts/${shift._id}/report`).catch(() => undefined)}><Icon name="printer" className="h-3.5 w-3.5" />{shift.status === 'closed' ? 'Print Z report' : 'Print X report'}</Button></div>
          {shift.status === 'closed' && <p>Counted {money(shift.countedCashCents)}{blind ? '' : ' · variance '}{!blind && <strong className={shift.varianceCents < 0 ? 'text-red-600' : ''}>{money(shift.varianceCents)}</strong>}</p>}
          <ErrorBox error={error} />
        </div>
      )}
      {approval && <OverrideModal permission={approval.permission} message={approval.message} onClose={() => setApproval(null)} onApproved={(token) => { setApproval(null); close(token); }} />}
    </Modal>
  );
}
