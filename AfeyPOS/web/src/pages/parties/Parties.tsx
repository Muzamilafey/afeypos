import { useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, download, newRequestId } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useList } from '../../lib/hooks';
import { date, dateTime, money, todayLocal } from '../../lib/format';
import { DataTable } from '../../components/DataTable';
import { Button, Card, Checkbox, ErrorBox, Field, Input, Loading, Modal, MoneyInput, PageHeader, Select, Stat, StatusBadge, useToast } from '../../components/ui';
import { CustomerCrmPanel } from '../crm/CRM';
import { Icon } from '../../components/icons';
import { PdfButton } from '../../components/DocumentActions';

/** Delivery record per supplier: on time, lead time, complete deliveries, damaged goods and price changes. */
function SupplierPerformanceCard() {
  const q = useQuery({ queryKey: ['supplier-performance'], queryFn: () => api<{ data: any[]; notes: string }>('/reports/supplier-performance') });
  const rows = (q.data?.data ?? []).filter((r) => r.orders > 0 || r.delivered > 0);
  const pct = (v: number | null) => (v === null ? '—' : `${v}%`);
  return (
    <Card className="mt-4" title="Supplier performance">
      {rows.length === 0 ? <p className="text-sm text-ink-500">Shows once purchase orders have been sent and received.</p> : (
        <table className="w-full text-sm" data-testid="supplier-performance">
          <thead><tr className="text-left text-xs text-ink-500"><th className="py-1">Supplier</th><th className="num">Orders</th><th className="num">On time</th><th className="num">Avg lead time</th><th className="num">Complete</th><th className="num">Damaged</th><th className="num">Price changes</th><th className="num">We owe</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.supplierId} className="border-t border-ink-100 dark:border-ink-800">
              <td className="py-1.5 font-medium">{r.supplier}</td><td className="num">{r.orders}</td>
              <td className={`num ${r.onTimePct !== null && r.onTimePct < 70 ? 'text-red-600' : ''}`}>{pct(r.onTimePct)}</td>
              <td className="num">{r.avgLeadDays === null ? '—' : `${r.avgLeadDays} d`}</td>
              <td className={`num ${r.fillRatePct !== null && r.fillRatePct < 90 ? 'text-amber-600' : ''}`}>{pct(r.fillRatePct)}</td>
              <td className={`num ${r.damagedPct > 2 ? 'text-amber-600' : ''}`}>{r.damagedPct}%</td>
              <td className="num">{r.priceChanges ? `${r.priceChanges} (avg ${r.avgPriceChangePct > 0 ? '+' : ''}${r.avgPriceChangePct}%)` : '—'}</td>
              <td className="num">{money(r.balanceCents)}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {q.data?.notes && <p className="mt-2 text-xs text-ink-500">{q.data.notes}</p>}
    </Card>
  );
}

function PartyForm({ kind, initial, onSaved, onClose }: { kind: 'customer' | 'supplier'; initial?: any; onSaved: () => void; onClose: () => void }) {
  const { me, can } = useAuth();
  const [f, setF] = useState<any>(initial ? { ...initial, dateOfBirth: initial.dateOfBirth?.slice(0, 10) ?? '', tagsText: (initial.tags ?? []).join(', ') } : { name: '', phone: '', email: '', taxPin: '', address: '', kind: 'retail', priceList: 'retail', creditLimitCents: 0, paymentTermsDays: 30, leadTimeDays: 7 });
  const [error, setError] = useState<unknown>(null);
  const set = (k: string) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const save = async () => {
    try {
      const body: any = { name: f.name, phone: f.phone || undefined, email: f.email || undefined, taxPin: f.taxPin || undefined, address: f.address || undefined, paymentTermsDays: Number(f.paymentTermsDays) };
      if (kind === 'customer') Object.assign(body, { kind: f.kind === 'walk_in' ? 'retail' : f.kind, priceList: f.priceList, creditLimitCents: f.creditLimitCents, dateOfBirth: f.dateOfBirth || undefined, tags: String(f.tagsText ?? '').split(',').map((x) => x.trim()).filter(Boolean), marketingOptIn: Boolean(f.marketingOptIn) });
      else Object.assign(body, { contactPerson: f.contactPerson || undefined, leadTimeDays: Number(f.leadTimeDays ?? 7) });
      const path = kind === 'customer' ? '/customers' : '/suppliers';
      if (initial?._id) await api(`${path}/${initial._id}`, { method: 'PATCH', body });
      else await api(path, { body });
      onSaved();
    } catch (e) { setError(e); }
  };
  return (
    <Modal open onClose={onClose} title={initial ? `Edit ${kind}` : `New ${kind}`} footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={save}>Save</Button></>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name" className="sm:col-span-2"><Input value={f.name} onChange={set('name')} autoFocus /></Field>
        <Field label="Phone"><Input value={f.phone ?? ''} onChange={set('phone')} /></Field>
        <Field label="Email"><Input value={f.email ?? ''} onChange={set('email')} /></Field>
        <Field label="KRA PIN / Tax ID"><Input value={f.taxPin ?? ''} onChange={set('taxPin')} /></Field>
        <Field label="Payment terms (days)"><Input type="number" value={f.paymentTermsDays} onChange={set('paymentTermsDays')} /></Field>
        {kind === 'supplier' && <Field label="Delivery lead time (days)" hint="From order to delivery; used for suggested orders"><Input type="number" min={0} value={f.leadTimeDays ?? 7} onChange={set('leadTimeDays')} /></Field>}
        <Field label="Address" className="sm:col-span-2"><Input value={f.address ?? ''} onChange={set('address')} /></Field>
        {kind === 'customer' && (
          <>
            <Field label="Customer type"><Select value={f.kind} onChange={set('kind')} options={['retail', 'wholesale', 'contractor', 'corporate'].map((x) => ({ value: x, label: x }))} /></Field>
            <Field label="Price list"><Select value={f.priceList} onChange={set('priceList')} options={me!.capabilities.priceLists.map((x) => ({ value: x, label: x }))} /></Field>
            <Field label="Date of birth (for birthday greetings)"><Input type="date" value={f.dateOfBirth ?? ''} onChange={set('dateOfBirth')} /></Field>
            <Field label="Tags" hint="Comma separated, e.g. hotel, estate A"><Input value={f.tagsText ?? ''} onChange={set('tagsText')} /></Field>
            <div className="sm:col-span-2"><Checkbox label="Agrees to receive offers by SMS / email (ask the customer)" checked={Boolean(f.marketingOptIn)} onChange={(v) => setF({ ...f, marketingOptIn: v })} /></div>
            {me!.capabilities.modules.includes('customerCredit') && <Field label="Credit limit" hint={can('credit.approve') ? undefined : 'Requires credit approval permission'}><MoneyInput value={f.creditLimitCents} onChange={(v) => setF({ ...f, creditLimitCents: v ?? 0 })} disabled={!can('credit.approve')} /></Field>}
          </>
        )}
      </div>
      <div className="mt-3"><ErrorBox error={error} /></div>
    </Modal>
  );
}

export function PartiesPage({ kind }: { kind: 'customer' | 'supplier' }) {
  const nav = useNavigate();
  const qc = useQueryClient();
  const { can } = useAuth();
  const [page, setPage] = useState(1);
  const [q, setQ] = useState('');
  const [creating, setCreating] = useState(false);
  const path = kind === 'customer' ? '/customers' : '/suppliers';
  const list = useList([path], path, { page, q: q || undefined, limit: 25 });
  return (
    <div>
      <PageHeader title={kind === 'customer' ? 'Customers' : 'Suppliers'} actions={can(kind === 'customer' ? 'customers.manage' : 'suppliers.manage') && <Button onClick={() => setCreating(true)}><Icon name="plus" className="h-4 w-4" />New {kind}</Button>} />
      <div className="card">
        <div className="border-b border-ink-100 p-3 dark:border-ink-800"><Input className="max-w-sm" placeholder="Search name, phone or code" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} /></div>
        <DataTable rows={list.data?.data} loading={list.isLoading} error={list.error} page={page} total={list.data?.total} limit={25} onPage={setPage} onRowClick={(r: any) => nav(`${path}/${r._id}`)}
          columns={[
            { key: 'n', header: 'Name', render: (r: any) => <div><div className="font-medium">{r.name}</div><div className="text-xs text-ink-500">{r.code}</div></div> },
            { key: 'p', header: 'Phone', render: (r: any) => r.phone ?? '—' },
            ...(kind === 'customer' ? [{ key: 'k', header: 'Type', render: (r: any) => r.kind.replace('_', ' ') }, { key: 'l', header: 'Credit limit', className: 'num', render: (r: any) => money(r.creditLimitCents) }] : []),
            { key: 'b', header: kind === 'customer' ? 'Owes us' : 'We owe', className: 'num', render: (r: any) => <span className={r.balanceCents > 0 ? 'font-medium text-red-600' : ''}>{money(r.balanceCents)}</span> },
          ]} />
      </div>
      {kind === 'supplier' && can('purchasing.read') && <SupplierPerformanceCard />}
      {creating && <PartyForm kind={kind} onClose={() => setCreating(false)} onSaved={() => { setCreating(false); qc.invalidateQueries({ queryKey: [path] }); }} />}
    </div>
  );
}

/** A supplier's quotation requests and purchase orders, with their PDFs. */
function SupplierPurchasing({ supplierId }: { supplierId: string }) {
  const quotes = useQuery({ queryKey: ['supplier-quotations', supplierId], queryFn: () => api<{ data: any[] }>('/supplier-quotations', { query: { supplierId, limit: 10 } }).then((r) => r.data) });
  const pos = useQuery({ queryKey: ['pos', supplierId], queryFn: () => api<{ data: any[] }>('/purchase-orders', { query: { supplierId, limit: 10 } }).then((r) => r.data) });
  return (
    <div className="mt-4 grid gap-4 lg:grid-cols-2">
      <Card title="Quotations" actions={<Link className="text-xs text-brand-600 hover:underline" to="/purchasing/quotations">All quotations</Link>}>
        <DataTable rows={quotes.data} loading={quotes.isLoading} empty="No quotation requests yet" columns={[{ key: 'n', header: 'Number', render: (q: any) => q.number }, { key: 'd', header: 'Date', render: (q: any) => date(q.createdAt) }, { key: 't', header: 'Quoted', className: 'num', render: (q: any) => (q.totalCents ? money(q.totalCents) : '—') }, { key: 's', header: 'Status', render: (q: any) => <StatusBadge status={q.status} /> }, { key: 'f', header: '', render: (q: any) => <PdfButton kind="supplier_quotation" id={q._id} /> }]} />
      </Card>
      <Card title="Purchase orders" actions={<Link className="text-xs text-brand-600 hover:underline" to="/purchasing">All orders</Link>}>
        <DataTable rows={pos.data} loading={pos.isLoading} empty="No purchase orders yet" columns={[{ key: 'n', header: 'PO', render: (o: any) => o.number }, { key: 'd', header: 'Date', render: (o: any) => date(o.createdAt) }, { key: 't', header: 'Total', className: 'num', render: (o: any) => money(o.totalCents) }, { key: 's', header: 'Status', render: (o: any) => <StatusBadge status={o.status} /> }, { key: 'f', header: '', render: (o: any) => <PdfButton kind="purchase_order" id={o._id} /> }]} />
      </Card>
    </div>
  );
}

function Info({ label, value }: { label: string; value: ReactNode }) {
  if (value === undefined || value === null || value === '' ) return null;
  return <div><dt className="text-[11px] font-bold uppercase tracking-wide text-ink-500">{label}</dt><dd className="mt-0.5 text-sm">{value}</dd></div>;
}

/** Contact and account details of the customer or supplier. */
function ProfileCard({ kind, p }: { kind: 'customer' | 'supplier'; p: any }) {
  return (
    <Card title="Profile & contact" className="mt-4">
      <dl className="grid gap-3 sm:grid-cols-3 lg:grid-cols-4">
        <Info label="Phone" value={p.phone} />
        <Info label="Email" value={p.email} />
        <Info label="Address" value={p.address} />
        <Info label="KRA PIN" value={p.taxPin} />
        {kind === 'customer' ? <>
          <Info label="Type" value={p.kind?.replace('_', ' ')} />
          <Info label="Price list" value={p.priceList} />
          <Info label="Payment terms" value={p.paymentTermsDays ? `${p.paymentTermsDays} days` : undefined} />
          <Info label="Loyalty card" value={p.loyaltyCardNo} />
          <Info label="Date of birth" value={p.dateOfBirth ? date(p.dateOfBirth) : undefined} />
          <Info label="How they found us" value={p.source} />
          <Info label="Agreed to messages" value={p.marketingOptIn ? 'Yes' : 'No'} />
          <Info label="Tags" value={p.tags?.length ? <span className="flex flex-wrap gap-1">{p.tags.map((t: string) => <span key={t} className="rounded-full bg-ink-100 px-2 py-0.5 text-xs dark:bg-ink-800">{t}</span>)}</span> : undefined} />
        </> : <>
          <Info label="Contact person" value={p.contactPerson} />
          <Info label="Payment terms" value={p.paymentTermsDays ? `${p.paymentTermsDays} days` : undefined} />
          <Info label="Lead time" value={p.leadTimeDays ? `${p.leadTimeDays} days` : undefined} />
        </>}
        <Info label="Notes" value={p.notes} />
      </dl>
    </Card>
  );
}

/** Supplier reliability: on-time deliveries, fill rate, average lead time and damaged goods. */
function SupplierReliabilityCard({ supplierId }: { supplierId: string }) {
  const q = useQuery({ queryKey: ['supplier-performance', supplierId], queryFn: () => api<{ data: any[] }>('/reports/supplier-performance', { query: { supplierId } }).then((r) => r.data) });
  const d = q.data?.[0];
  if (!q.isLoading && !d) return null;
  return (
    <Card title="Supplier performance" className="mt-4">
      {d ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Stat label="Orders" value={String(d.orders ?? 0)} hint={`${d.delivered ?? 0} delivered`} />
          <Stat label="On-time deliveries" value={d.onTimePct == null ? '—' : `${d.onTimePct}%`} tone={d.onTimePct != null && d.onTimePct < 80 ? 'red' : undefined} />
          <Stat label="Fill rate" value={d.fillRatePct == null ? '—' : `${d.fillRatePct}%`} hint="Received ÷ ordered" />
          <Stat label="Avg lead time" value={d.avgLeadDays == null ? '—' : `${d.avgLeadDays} days`} hint={d.damagedPct ? `${d.damagedPct}% damaged` : undefined} />
        </div>
      ) : <Loading />}
    </Card>
  );
}

export function PartyDetailPage({ kind }: { kind: 'customer' | 'supplier' }) {
  const { id } = useParams();
  const qc = useQueryClient();
  const toast = useToast();
  const { can, has } = useAuth();
  const path = kind === 'customer' ? '/customers' : '/suppliers';
  const q = useQuery({ queryKey: [path, id], queryFn: () => api<{ data: any }>(`${path}/${id}`).then((r) => r.data) });
  // Suppliers have the same statement as customers: what was bought, paid and is still owed.
  const statement = useQuery({ queryKey: [path, id, 'statement'], queryFn: () => api<{ data: any }>(`/${kind === 'customer' ? 'customers' : 'suppliers'}/${id}/statement`).then((r) => r.data) });
  const [editing, setEditing] = useState(false);
  const [paying, setPaying] = useState(false);
  const [addingCharge, setAddingCharge] = useState(false);
  const [pay, setPay] = useState<{ amountCents: number | null; method: string; reference: string }>({ amountCents: null, method: 'cash', reference: '' });
  const [requestId, setRequestId] = useState(newRequestId);
  const [error, setError] = useState<unknown>(null);
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorBox error={q.error} />;
  const p = q.data;
  const entries = statement.data?.entries ?? (kind === 'customer' ? [] : p.entries ?? []);
  const ageing = statement.data?.ageing ?? (kind === 'customer' ? undefined : p.ageing);
  const canPay = kind === 'customer' ? can('customers.payments') && has('customerCredit') : can('suppliers.pay');
  return (
    <div>
      <PageHeader title={p.name} subtitle={`${p.code}${p.phone ? ' · ' + p.phone : ''}`} actions={<>
        <Button variant="secondary" onClick={() => setEditing(true)}>Edit</Button>
        {(p.email || p.phone) && can('comms.send') && <Link to={`/communications?audience=${kind === 'customer' ? 'customers' : 'suppliers'}`}><Button variant="secondary">Message</Button></Link>}
        {(p.email || p.phone) && <Button variant="secondary" onClick={() => api(`/${kind === 'customer' ? 'customers' : 'suppliers'}/${id}/statement/send`, { body: {} }).then(() => toast.success('Statement queued')).catch(toast.error)}>Send statement</Button>}
        {kind === 'supplier' && can('suppliers.manage') && <Button variant="secondary" onClick={() => setAddingCharge(true)}>Add payable</Button>}
        {canPay && <Button onClick={() => setPaying(true)}>{kind === 'customer' ? 'Receive payment' : 'Pay supplier'}</Button>}
      </>} />
      <div className="grid gap-3 sm:grid-cols-4">
        <Stat label={kind === 'customer' ? 'Balance owed' : 'We owe'} value={money(p.balanceCents)} tone={p.balanceCents > 0 ? 'red' : undefined} />
        {kind === 'customer' && <Stat label="Credit limit" value={money(p.creditLimitCents)} hint={`Available ${money(Math.max(0, p.creditLimitCents - p.balanceCents))}`} />}
        {ageing && <Stat label="Overdue > 30 days" value={money((ageing.d31_60 ?? 0) + (ageing.d61_90 ?? 0) + (ageing.d90plus ?? 0))} />}
        {kind === 'customer' && has('loyalty') && <Stat label="Loyalty points" value={p.loyaltyPoints} />}
      </div>
      {ageing && (
        <Card title="Ageing" className="mt-4">
          <div className="grid grid-cols-5 gap-2 text-sm">{[['Current', ageing.current], ['1-30', ageing.d1_30], ['31-60', ageing.d31_60], ['61-90', ageing.d61_90], ['90+', ageing.d90plus]].map(([l, v]) => <div key={l as string}><div className="label">{l}</div>{money(v as number)}</div>)}</div>
        </Card>
      )}
      <ProfileCard kind={kind} p={p} />
      {kind === 'customer' && (p.recentSales?.length ?? 0) > 0 && (
        <Card title="Recent purchases" className="mt-4" actions={<Link className="text-xs text-brand-600 hover:underline" to="/sales">All sales</Link>}>
          <DataTable rows={p.recentSales.map((r: any) => ({ ...r, id: r._id }))} columns={[
            { key: 'n', header: 'Receipt', render: (r: any) => <Link className="font-semibold hover:text-brand-600" to={`/sales/${r._id}`}>{r.number}</Link> },
            { key: 'd', header: 'Date', render: (r: any) => dateTime(r.completedAt) },
            { key: 's', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
            { key: 'c', header: 'On credit', className: 'num', render: (r: any) => (r.creditCents ? money(r.creditCents) : '—') },
            { key: 't', header: 'Total', className: 'num', render: (r: any) => money(r.totalCents) },
          ]} />
        </Card>
      )}
      {kind === 'supplier' && has('purchasing') && can('purchasing.read') && <SupplierReliabilityCard supplierId={p._id} />}
      {kind === 'customer' && has('crm') && <CustomerCrmPanel customerId={p._id} customer={p} />}
      <Card title="Account history" className="mt-4">
        <table className="min-w-full text-sm"><thead><tr><th className="th">Date</th><th className="th">Type</th><th className="th">Document</th><th className="th">Due</th><th className="th num">Amount</th><th className="th num">Balance</th></tr></thead>
          <tbody>{entries.map((e: any) => <tr key={e._id}><td className="td">{dateTime(e.at)}</td><td className="td">{e.kind.replace('_', ' ')}</td><td className="td"><div>{e.ref?.number} {e.reference && !String(e.reference).startsWith('req:') ? e.reference : ''}</div>{e.kind === 'supplier_charge' && e.notes && <div className="mt-1 max-w-sm whitespace-normal text-xs text-ink-500">{e.notes}</div>}{e.attachmentFileId && <SupplierAttachmentLink fileId={e.attachmentFileId} />}</td><td className="td">{e.dueDate ? date(e.dueDate) : ''}</td><td className="td num">{money(e.amountCents)}</td><td className="td num">{money(e.balanceAfterCents)}</td></tr>)}</tbody></table>
      </Card>
      {kind === 'supplier' && has('purchasing') && can('purchasing.read') && <SupplierPurchasing supplierId={p._id} />}
      {kind === 'supplier' && p.goodsReceipts?.length > 0 && (
        <Card title="Goods received" className="mt-4">
          <DataTable rows={p.goodsReceipts} columns={[{ key: 'n', header: 'GRN', render: (g: any) => g.number }, { key: 'i', header: 'Invoice', render: (g: any) => g.supplierInvoiceNo ?? '—' }, { key: 'd', header: 'Due', render: (g: any) => date(g.dueDate) }, { key: 't', header: 'Total', className: 'num', render: (g: any) => money(g.totalCents) }, { key: 'p', header: 'Paid', className: 'num', render: (g: any) => money(g.paidCents) }, { key: 'f', header: '', render: (g: any) => <PdfButton kind="goods_receipt" id={g._id} /> }]} />
        </Card>
      )}
      {editing && <PartyForm kind={kind} initial={p} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); qc.invalidateQueries({ queryKey: [path, id] }); }} />}
      {addingCharge && kind === 'supplier' && <SupplierChargeModal supplierId={p._id} supplierName={p.name} paymentTermsDays={p.paymentTermsDays} onClose={() => setAddingCharge(false)} onSaved={() => {
        setAddingCharge(false);
        void qc.invalidateQueries({ queryKey: [path, id] });
        void qc.invalidateQueries({ queryKey: [path, id, 'statement'] });
        void qc.invalidateQueries({ queryKey: ['payables'] });
      }} />}
      <Modal open={paying} onClose={() => setPaying(false)} title={kind === 'customer' ? 'Receive payment' : 'Pay supplier'} size="sm" footer={<Button onClick={async () => {
        try {
          await api(`${path}/${id}/payments`, { body: { clientRequestId: requestId, amountCents: pay.amountCents, method: pay.method, reference: pay.reference || undefined }, idempotencyKey: requestId });
          setPaying(false); setRequestId(newRequestId()); setPay({ amountCents: null, method: 'cash', reference: '' });
          qc.invalidateQueries({ queryKey: [path, id] }); toast.success('Payment recorded');
        } catch (e) { setError(e); }
      }} disabled={!pay.amountCents}>Record payment</Button>}>
        <div className="space-y-3">
          <Field label="Amount"><MoneyInput value={pay.amountCents} onChange={(v) => setPay({ ...pay, amountCents: v })} autoFocus /></Field>
          <Field label="Method"><Select value={pay.method} onChange={(e) => setPay({ ...pay, method: e.target.value })} options={['cash', 'bank', 'cheque', 'card', 'other', ...(kind === 'supplier' ? ['mpesa'] : [])].map((x) => ({ value: x, label: x }))} /></Field>
          <Field label="Reference"><Input value={pay.reference} onChange={(e) => setPay({ ...pay, reference: e.target.value })} /></Field>
          <p className="text-xs text-ink-500">Allocated automatically to the oldest open {kind === 'customer' ? 'invoices' : 'supplier balances by due date'}. M-Pesa account payments from customers are recorded from the M-Pesa page.</p>
          <ErrorBox error={error} />
        </div>
      </Modal>
    </div>
  );
}

function SupplierChargeModal({ supplierId, supplierName, paymentTermsDays, onClose, onSaved }: { supplierId: string; supplierName: string; paymentTermsDays?: number; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [amountCents, setAmountCents] = useState<number | null>(null);
  const [reason, setReason] = useState('');
  const [reference, setReference] = useState('');
  const [dueDate, setDueDate] = useState(() => {
    const due = new Date(`${todayLocal()}T00:00:00.000Z`);
    due.setUTCDate(due.getUTCDate() + Math.max(0, Number(paymentTermsDays ?? 0)));
    return due.toISOString().slice(0, 10);
  });
  const [attachmentFileId, setAttachmentFileId] = useState('');
  const [requestId] = useState(newRequestId);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(`/suppliers/${supplierId}/charges`, { body: { amountCents, reason: reason.trim(), dueDate, reference: reference.trim() || undefined, attachmentFileId: attachmentFileId || undefined }, idempotencyKey: requestId });
      toast.success('Supplier payable added');
      onSaved();
    } catch (e) { setError(e); }
    finally { setBusy(false); }
  };
  return <Modal open onClose={onClose} title="Add payable" subtitle={`Add an amount owed to ${supplierName}`} size="md" footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={busy} disabled={!amountCents || amountCents <= 0 || reason.trim().length < 3 || !dueDate} onClick={() => void save()}>Add payable</Button></>}>
    <div className="space-y-3">
      <Field label="Amount owed"><MoneyInput value={amountCents} onChange={setAmountCents} autoFocus /></Field>
      <Field label="Reason"><textarea className="input min-h-20" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="What is this amount for?" /></Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Due date"><Input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} /></Field>
        <Field label="Supplier invoice / reference (optional)"><Input maxLength={100} value={reference} onChange={(e) => setReference(e.target.value)} /></Field>
      </div>
      <SupplierChargeAttachment fileId={attachmentFileId} onChange={setAttachmentFileId} />
      <p className="text-xs text-ink-500">This adds a supplier charge without changing stock. It increases the supplier balance, appears in payable ageing and is paid down by supplier payments.</p>
      <ErrorBox error={error} />
    </div>
  </Modal>;
}

function SupplierChargeAttachment({ fileId, onChange }: { fileId: string; onChange: (id: string) => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const upload = async (file: File) => {
    if (file.size > 3 * 1024 * 1024) { toast.error('The file must be smaller than 3 MB'); return; }
    setBusy(true);
    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
        reader.onerror = () => reject(new Error('Could not read this file'));
        reader.readAsDataURL(file);
      });
      const result = await api<{ data: { id: string } }>('/files', { body: { base64, purpose: 'attachment' } });
      onChange(result.data.id);
      toast.success('Document attached');
    } catch (e) { toast.error(e); }
    finally { setBusy(false); }
  };
  return <div>
    <div className="label">Attachment (optional)</div>
    <div className="flex flex-wrap items-center gap-2">
      <label className="cursor-pointer"><span className="inline-flex rounded-sm border border-ink-300 px-3 py-2 text-sm hover:bg-ink-50 dark:border-ink-700 dark:hover:bg-ink-800">{busy ? 'Uploading…' : fileId ? 'Replace document' : 'Attach photo or PDF'}</span><input type="file" accept="image/png,image/jpeg,image/webp,application/pdf" className="hidden" aria-label="Supplier bill attachment" onChange={(e) => e.target.files?.[0] && void upload(e.target.files[0])} /></label>
      {fileId && <><span className="text-xs text-emerald-700 dark:text-emerald-300">Attached</span><Button size="sm" variant="ghost" onClick={() => onChange('')}>Remove</Button></>}
    </div>
  </div>;
}

function SupplierAttachmentLink({ fileId }: { fileId: string }) {
  const toast = useToast();
  const extension = fileId.split('.').pop() || 'pdf';
  return <div><Button size="sm" variant="ghost" className="px-0 text-brand-600" onClick={() => void download(`/files/${fileId}`, `supplier-document.${extension}`).catch(toast.error)}>Download attachment</Button></div>;
}

export { StatusBadge };
