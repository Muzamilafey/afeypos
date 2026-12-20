import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, download, openPrintable } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useList, useLocations } from '../../lib/hooks';
import { date, money } from '../../lib/format';
import { DataTable } from '../../components/DataTable';
import { Badge, Button, Card, Checkbox, ErrorBox, Field, Input, Loading, Modal, MoneyInput, PageHeader, Select, Stat, StatusBadge, Tabs, useConfirm, useToast } from '../../components/ui';
import { Icon } from '../../components/icons';
import { ReportActions } from '../../components/ReportActions';

const thisMonth = () => new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 7);
const lastMonth = () => {
  const d = new Date(Date.now() + 3 * 3600_000);
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 7);
};
const PAY_TYPES = [{ value: 'monthly', label: 'Monthly salary' }, { value: 'daily', label: 'Daily rate' }, { value: 'hourly', label: 'Hourly rate' }];
const PAY_METHODS = [{ value: 'mpesa', label: 'M-Pesa' }, { value: 'bank', label: 'Bank' }, { value: 'cash', label: 'Cash' }];

// ---------------- employees ----------------

export function EmployeesPage() {
  const nav = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('active');
  const [tab, setTab] = useState('employees');
  const list = useList(['employees'], '/hr/employees', { q: q || undefined, status: status || undefined, limit: 100 });
  const [edit, setEdit] = useState<any>(null);
  return (
    <div>
      <PageHeader title="People" subtitle="Employees, schedules, payroll and attendance" actions={tab === 'employees' ? <>
        <Button variant="secondary" onClick={() => api<{ count: number }>('/hr/employees/import-users', { body: {} }).then((r) => { toast.success(`${r.count} staff logins added as employees`); qc.invalidateQueries({ queryKey: ['employees'] }); }).catch(toast.error)}>Add staff logins</Button>
        <Button onClick={() => setEdit({ name: '', payType: 'monthly', payMethod: 'mpesa', employmentType: 'permanent', rateCents: 0, allowances: [], deductions: [], annualLeaveDays: 21 })}><Icon name="plus" className="h-4 w-4" />Add employee</Button>
      </> : undefined} />
      <Tabs tabs={[{ key: 'employees', label: 'Employees' }, { key: 'schedules', label: 'Shift schedules' }]} value={tab} onChange={setTab} />
      {tab === 'employees' ? <>
        <div className="mb-3 flex flex-wrap gap-2">
          <Input className="max-w-xs" placeholder="Search name, number, ID or phone" value={q} onChange={(e) => setQ(e.target.value)} />
          <Select className="max-w-[12rem]" value={status} onChange={(e) => setStatus(e.target.value)} options={[{ value: 'active', label: 'Active' }, { value: 'suspended', label: 'Suspended' }, { value: 'terminated', label: 'Left' }, { value: '', label: 'All' }]} />
        </div>
        <div className="card"><DataTable rows={list.data?.data} loading={list.isLoading} empty="No employees yet" onRowClick={(r: any) => nav(`/hr/employees/${r._id}`)} columns={[
          { key: 'no', header: 'No.', render: (r: any) => r.employeeNo },
          { key: 'n', header: 'Name', render: (r: any) => <div><div className="font-medium">{r.name}</div><div className="text-xs text-ink-500">{r.jobTitle}</div></div> },
          { key: 't', header: 'Type', render: (r: any) => r.employmentType },
          { key: 'p', header: 'Pay', className: 'num', render: (r: any) => (r.rateCents ? `${money(r.rateCents)}${r.payType === 'monthly' ? '' : r.payType === 'daily' ? ' / day' : ' / hour'}` : <Badge tone="amber">not set</Badge>) },
          { key: 'm', header: 'Paid by', render: (r: any) => r.payMethod },
          { key: 's', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
        ]} /></div>
      </> : <ShiftSchedules />}
      {edit && <EmployeeEditor employee={edit} onClose={() => setEdit(null)} onSaved={(e) => { setEdit(null); qc.invalidateQueries({ queryKey: ['employees'] }); nav(`/hr/employees/${e._id}`); }} />}
    </div>
  );
}

function ItemsEditor({ label, items, onChange, taxable }: { label: string; items: any[]; onChange: (v: any[]) => void; taxable?: boolean }) {
  return (
    <div className="sm:col-span-2">
      <div className="label">{label}</div>
      {items.map((it, i) => (
        <div key={i} className="mb-2 flex flex-wrap items-center gap-2">
          <Input className="w-48" placeholder="Name" value={it.name} onChange={(e) => onChange(items.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
          <MoneyInput className="w-36" value={it.amountCents} onChange={(c) => onChange(items.map((x, j) => (j === i ? { ...x, amountCents: c ?? 0 } : x)))} />
          {taxable && <Checkbox label="Taxable" checked={it.taxable !== false} onChange={(v) => onChange(items.map((x, j) => (j === i ? { ...x, taxable: v } : x)))} />}
          <Button size="sm" variant="ghost" aria-label="Remove" onClick={() => onChange(items.filter((_, j) => j !== i))}><Icon name="x" className="h-4 w-4" /></Button>
        </div>
      ))}
      <Button size="sm" variant="secondary" onClick={() => onChange([...items, { name: '', amountCents: 0, ...(taxable ? { taxable: true } : {}) }])}><Icon name="plus" className="h-4 w-4" />Add</Button>
    </div>
  );
}

function EmployeeEditor({ employee, onClose, onSaved }: { employee: any; onClose: () => void; onSaved: (e: any) => void }) {
  const locs = useLocations();
  const managers = useList(['employees', 'managers'], '/hr/employees', { status: 'active', limit: 200 });
  const today = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
  const [f, setF] = useState<any>({ ...employee, startDate: employee.startDate?.slice(0, 10) ?? '', confirmationDate: employee.confirmationDate?.slice(0, 10) ?? '', contractEndDate: employee.contractEndDate?.slice(0, 10) ?? '', effectiveAt: today });
  const [error, setError] = useState<unknown>(null);
  const set = (k: string, v: unknown) => setF((x: any) => ({ ...x, [k]: v }));
  const save = async () => {
    setError(null);
    try {
      const body: any = {
        name: f.name, employeeNo: f.employeeNo || undefined, idNumber: f.idNumber || undefined, kraPin: f.kraPin ?? '', nssfNo: f.nssfNo || undefined, shifNo: f.shifNo || undefined,
        phone: f.phone || undefined, email: f.email ?? '', address: f.address || undefined, branchId: f.branchId || null, managerId: f.managerId || null, department: f.department || undefined, jobTitle: f.jobTitle || undefined,
        employmentType: f.employmentType, payType: f.payType, rateCents: f.rateCents ?? 0, allowances: f.allowances.filter((a: any) => a.name), deductions: f.deductions.filter((a: any) => a.name),
        pensionCents: f.pensionCents ?? 0, payMethod: f.payMethod, mpesaPhone: f.mpesaPhone || undefined, bank: f.bank, startDate: f.startDate || undefined, confirmationDate: f.confirmationDate || null, contractEndDate: f.contractEndDate || null, status: f.status ?? 'active',
        annualLeaveDays: Number(f.annualLeaveDays ?? 21), leaveOpeningDays: Number(f.leaveOpeningDays ?? 0),
        emergencyContact: { name: f.emergencyContact?.name || undefined, relationship: f.emergencyContact?.relationship || undefined, phone: f.emergencyContact?.phone || undefined },
      };
      if (employee._id) body.effectiveAt = f.effectiveAt;
      else delete body.status;
      const r = employee._id ? await api<{ data: any }>(`/hr/employees/${employee._id}`, { method: 'PATCH', body }) : await api<{ data: any }>('/hr/employees', { body });
      onSaved(r.data);
    } catch (e) {
      setError(e);
    }
  };
  const rateLabel = f.payType === 'monthly' ? 'Basic salary per month' : f.payType === 'daily' ? 'Rate per day' : 'Rate per hour';
  return (
    <Modal open onClose={onClose} title={employee._id ? `Edit ${employee.name}` : 'Add employee'} size="xl" footer={<Button onClick={save}>Save</Button>}>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Full name"><Input value={f.name} onChange={(e) => set('name', e.target.value)} /></Field>
        <Field label="Employee number" hint={employee._id ? undefined : 'Empty: next EMP- number'}><Input value={f.employeeNo ?? ''} onChange={(e) => set('employeeNo', e.target.value)} /></Field>
        <Field label="Job title"><Input value={f.jobTitle ?? ''} onChange={(e) => set('jobTitle', e.target.value)} /></Field>
        <Field label="National ID"><Input value={f.idNumber ?? ''} onChange={(e) => set('idNumber', e.target.value)} /></Field>
        <Field label="KRA PIN"><Input value={f.kraPin ?? ''} placeholder="A123456789B" onChange={(e) => set('kraPin', e.target.value.toUpperCase())} /></Field>
        <Field label="Phone"><Input value={f.phone ?? ''} onChange={(e) => set('phone', e.target.value)} /></Field>
        <Field label="NSSF number"><Input value={f.nssfNo ?? ''} onChange={(e) => set('nssfNo', e.target.value)} /></Field>
        <Field label="SHA / SHIF number"><Input value={f.shifNo ?? ''} onChange={(e) => set('shifNo', e.target.value)} /></Field>
        <Field label="Email"><Input value={f.email ?? ''} onChange={(e) => set('email', e.target.value)} /></Field>
        <Field label="Home address"><Input value={f.address ?? ''} onChange={(e) => set('address', e.target.value)} /></Field>
        <Field label="Branch"><Select value={f.branchId ?? ''} onChange={(e) => set('branchId', e.target.value)} placeholder="Head office / all" options={(locs.data?.branches ?? []).map((b) => ({ value: b._id, label: b.name }))} /></Field>
        <Field label="Department"><Input value={f.department ?? ''} onChange={(e) => set('department', e.target.value)} /></Field>
        <Field label="Reports to"><Select value={f.managerId ?? ''} onChange={(e) => set('managerId', e.target.value)} placeholder="No manager" options={(managers.data?.data ?? []).filter((m: any) => m._id !== employee._id).map((m: any) => ({ value: m._id, label: `${m.name} (${m.employeeNo})` }))} /></Field>
        <Field label="Start date"><Input type="date" value={f.startDate} onChange={(e) => set('startDate', e.target.value)} /></Field>
        <Field label="Confirmed on"><Input type="date" value={f.confirmationDate} onChange={(e) => set('confirmationDate', e.target.value)} /></Field>
        <Field label="Contract ends"><Input type="date" value={f.contractEndDate} onChange={(e) => set('contractEndDate', e.target.value)} /></Field>
        <Field label="Employment"><Select value={f.employmentType} onChange={(e) => set('employmentType', e.target.value)} options={[{ value: 'permanent', label: 'Permanent' }, { value: 'contract', label: 'Contract' }, { value: 'casual', label: 'Casual' }, { value: 'temporary', label: 'Temporary' }, { value: 'intern', label: 'Intern' }]} /></Field>
        <Field label="Paid"><Select value={f.payType} onChange={(e) => set('payType', e.target.value)} options={PAY_TYPES} /></Field>
        <Field label={rateLabel}><MoneyInput value={f.rateCents} onChange={(c) => set('rateCents', c ?? 0)} /></Field>
        <Field label="Pay salary by"><Select value={f.payMethod} onChange={(e) => set('payMethod', e.target.value)} options={PAY_METHODS} /></Field>
        {f.payMethod === 'mpesa' && <Field label="M-Pesa number"><Input value={f.mpesaPhone ?? ''} placeholder={f.phone || '07XX XXX XXX'} onChange={(e) => set('mpesaPhone', e.target.value)} /></Field>}
        {f.payMethod === 'bank' && <>
          <Field label="Bank"><Input value={f.bank?.name ?? ''} onChange={(e) => set('bank', { ...f.bank, name: e.target.value })} /></Field>
          <Field label="Account number"><Input value={f.bank?.accountNo ?? ''} onChange={(e) => set('bank', { ...f.bank, accountNo: e.target.value })} /></Field>
        </>}
        <Field label="Pension (extra, per month)"><MoneyInput value={f.pensionCents ?? 0} onChange={(c) => set('pensionCents', c ?? 0)} /></Field>
        <Field label="Annual leave days"><Input type="number" value={f.annualLeaveDays ?? 21} onChange={(e) => set('annualLeaveDays', e.target.value)} /></Field>
        <Field label="Leave days brought forward"><Input type="number" value={f.leaveOpeningDays ?? 0} onChange={(e) => set('leaveOpeningDays', e.target.value)} /></Field>
        <Field label="Emergency contact"><Input value={f.emergencyContact?.name ?? ''} onChange={(e) => set('emergencyContact', { ...f.emergencyContact, name: e.target.value })} /></Field>
        <Field label="Relationship"><Input value={f.emergencyContact?.relationship ?? ''} onChange={(e) => set('emergencyContact', { ...f.emergencyContact, relationship: e.target.value })} /></Field>
        <Field label="Emergency phone"><Input value={f.emergencyContact?.phone ?? ''} onChange={(e) => set('emergencyContact', { ...f.emergencyContact, phone: e.target.value })} /></Field>
        {employee._id && <Field label="Status"><Select value={f.status} onChange={(e) => set('status', e.target.value)} options={[{ value: 'active', label: 'Active' }, { value: 'suspended', label: 'Suspended' }, { value: 'terminated', label: 'Left the business' }]} /></Field>}
        {employee._id && <Field label="Change effective date" hint="Today or a past date; preserved in employee history"><Input type="date" max={today} value={f.effectiveAt} onChange={(e) => set('effectiveAt', e.target.value)} /></Field>}
      </div>
      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <ItemsEditor label="Monthly allowances" items={f.allowances} onChange={(v) => set('allowances', v)} taxable />
        <ItemsEditor label="Monthly deductions after tax (SACCO, welfare, loans)" items={f.deductions} onChange={(v) => set('deductions', v)} />
      </div>
      <div className="mt-3"><ErrorBox error={error} /></div>
    </Modal>
  );
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const defaultWeek = () => WEEKDAYS.map((_, dayOfWeek) => ({ dayOfWeek, working: dayOfWeek >= 1 && dayOfWeek <= 5, ...(dayOfWeek >= 1 && dayOfWeek <= 5 ? { startTime: '09:00', endTime: '17:00', breakMinutes: 60 } : { breakMinutes: 0 }) }));

function ShiftSchedules() {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const templates = useList(['shift-templates'], '/hr/shifts/templates', { status: 'all' });
  const assignments = useList(['shift-assignments'], '/hr/shifts/assignments', {});
  const [templateEditor, setTemplateEditor] = useState<any>(null);
  const [assignmentEditor, setAssignmentEditor] = useState(false);
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['shift-templates'] });
    qc.invalidateQueries({ queryKey: ['shift-assignments'] });
  };
  const today = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
  const endAssignment = async (assignment: any) => {
    if (!await confirm({ title: 'End schedule assignment?', message: `This employee will follow this schedule through ${today}.`, confirmLabel: 'End assignment' })) return;
    api(`/hr/shifts/assignments/${assignment._id}`, { method: 'PATCH', body: { effectiveTo: today } }).then(() => { toast.success('Schedule assignment ended'); refresh(); }).catch(toast.error);
  };
  return <>
    <div className="grid gap-4 xl:grid-cols-2">
      <Card title="Weekly shift patterns" actions={<Button size="sm" onClick={() => setTemplateEditor({ name: '', days: defaultWeek(), status: 'active' })}><Icon name="plus" className="h-4 w-4" />Add pattern</Button>}>
        <DataTable rows={templates.data?.data ?? []} loading={templates.isLoading} empty="No shift patterns created" columns={[
          { key: 'name', header: 'Pattern', render: (t: any) => <div><div className="font-medium">{t.name}</div><div className="text-xs text-ink-500">{t.department || 'All departments'}</div></div> },
          { key: 'days', header: 'Working days', render: (t: any) => t.days.filter((d: any) => d.working).map((d: any) => WEEKDAYS[d.dayOfWeek].slice(0, 3)).join(', ') || 'None' },
          { key: 'status', header: 'Status', render: (t: any) => <StatusBadge status={t.status} /> },
          { key: 'actions', header: '', render: (t: any) => <div className="flex gap-1"><Button size="sm" variant="secondary" onClick={() => setTemplateEditor(t)}>Edit</Button>{t.status === 'active' && <Button size="sm" variant="ghost" onClick={() => api(`/hr/shifts/templates/${t._id}`, { method: 'PATCH', body: { status: 'archived' } }).then(() => { toast.success('Shift pattern archived'); refresh(); }).catch(toast.error)}>Archive</Button>}</div> },
        ]} />
      </Card>
      <Card title="Employee assignments" actions={<Button size="sm" onClick={() => setAssignmentEditor(true)} disabled={!templates.data?.data?.some((t: any) => t.status === 'active')}><Icon name="plus" className="h-4 w-4" />Assign schedule</Button>}>
        <DataTable rows={assignments.data?.data ?? []} loading={assignments.isLoading} empty="No schedule assignments yet" columns={[
          { key: 'employee', header: 'Employee', render: (a: any) => <Link className="underline" to={`/hr/employees/${a.employeeId}`}>{a.employee?.name ?? 'Employee'} <span className="text-ink-500">{a.employee?.employeeNo}</span></Link> },
          { key: 'pattern', header: 'Pattern', render: (a: any) => a.template?.name ?? 'Archived pattern' },
          { key: 'period', header: 'Effective', render: (a: any) => `${date(a.effectiveFrom)} – ${a.effectiveTo ? date(a.effectiveTo) : 'Ongoing'}` },
          { key: 'action', header: '', render: (a: any) => !a.effectiveTo && a.effectiveFrom?.slice(0, 10) <= today && <Button size="sm" variant="ghost" onClick={() => endAssignment(a)}>End today</Button> },
        ]} />
        <p className="mt-3 text-xs text-ink-500">Assignments use inclusive effective dates. Overnight shifts are supported when the end time is earlier than the start time. Clock events remain the source for hours and payroll until attendance reconciliation is added.</p>
      </Card>
    </div>
    {templateEditor && <ShiftTemplateEditor template={templateEditor} onClose={() => setTemplateEditor(null)} onSaved={() => { setTemplateEditor(null); refresh(); }} />}
    {assignmentEditor && <ScheduleAssignmentEditor onClose={() => setAssignmentEditor(false)} onSaved={() => { setAssignmentEditor(false); refresh(); }} />}
  </>;
}

function ShiftTemplateEditor({ template, onClose, onSaved }: { template: any; onClose: () => void; onSaved: () => void }) {
  const locs = useLocations();
  const [f, setF] = useState<any>({ ...template, days: WEEKDAYS.map((_, i) => template.days?.find((d: any) => d.dayOfWeek === i) ?? { dayOfWeek: i, working: false, breakMinutes: 0 }) });
  const [error, setError] = useState<unknown>(null);
  const setDay = (index: number, change: Record<string, unknown>) => setF((x: any) => ({ ...x, days: x.days.map((d: any, i: number) => i === index ? { ...d, ...change } : d) }));
  const save = () => {
    setError(null);
    const body = { name: f.name, description: f.description || undefined, branchId: f.branchId || null, department: f.department || undefined, status: f.status, days: f.days.map((d: any) => d.working ? d : { dayOfWeek: d.dayOfWeek, working: false, breakMinutes: 0 }) };
    api(`/hr/shifts/templates${template._id ? `/${template._id}` : ''}`, { method: template._id ? 'PATCH' : 'POST', body }).then(onSaved).catch(setError);
  };
  return <Modal open onClose={onClose} title={template._id ? `Edit ${template.name}` : 'New weekly shift pattern'} size="xl" footer={<Button onClick={save}>Save pattern</Button>}>
    <div className="grid gap-3 sm:grid-cols-2">
      <Field label="Pattern name"><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="e.g. Shop floor, morning" /></Field>
      <Field label="Department (optional)"><Input value={f.department ?? ''} onChange={(e) => setF({ ...f, department: e.target.value })} /></Field>
      <Field label="Branch" hint="Blank is available to all branches for users with all-branch access"><Select value={f.branchId ?? ''} onChange={(e) => setF({ ...f, branchId: e.target.value })} placeholder="All branches" options={(locs.data?.branches ?? []).map((b) => ({ value: b._id, label: b.name }))} /></Field>
      <Field label="Description"><Input value={f.description ?? ''} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
    </div>
    <div className="mt-4 overflow-x-auto rounded border border-line">
      <table className="w-full text-sm"><thead><tr className="bg-slate-50 text-left"><th className="p-2">Day</th><th className="p-2">Working</th><th className="p-2">Start</th><th className="p-2">End</th><th className="p-2">Break (min)</th></tr></thead><tbody>
        {f.days.map((d: any, i: number) => <tr key={d.dayOfWeek} className="border-t border-line"><td className="p-2">{WEEKDAYS[d.dayOfWeek]}</td><td className="p-2"><Checkbox label="" checked={d.working} onChange={(v) => setDay(i, { working: v, ...(v ? { startTime: d.startTime || '09:00', endTime: d.endTime || '17:00' } : { breakMinutes: 0 }) })} /></td><td className="p-2"><Input type="time" disabled={!d.working} value={d.startTime ?? ''} onChange={(e) => setDay(i, { startTime: e.target.value })} /></td><td className="p-2"><Input type="time" disabled={!d.working} value={d.endTime ?? ''} onChange={(e) => setDay(i, { endTime: e.target.value })} /></td><td className="p-2"><Input type="number" min="0" max="600" disabled={!d.working} value={d.breakMinutes ?? 0} onChange={(e) => setDay(i, { breakMinutes: Number(e.target.value) })} /></td></tr>)}
      </tbody></table>
    </div>
    <p className="mt-2 text-xs text-ink-500">Times are local to the branch. An end time earlier than start means the shift continues past midnight. Rest days have no times.</p>
    <div className="mt-3"><ErrorBox error={error} /></div>
  </Modal>;
}

function ScheduleAssignmentEditor({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const employees = useList(['employees', 'schedule-pick'], '/hr/employees', { status: 'active', limit: 200 });
  const templates = useList(['shift-templates', 'schedule-pick'], '/hr/shifts/templates', { status: 'active' });
  const today = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
  const [f, setF] = useState<any>({ effectiveFrom: today });
  const [error, setError] = useState<unknown>(null);
  const save = () => api('/hr/shifts/assignments', { body: { employeeId: f.employeeId, templateId: f.templateId, effectiveFrom: f.effectiveFrom, effectiveTo: f.effectiveTo || null, notes: f.notes || undefined } }).then(onSaved).catch(setError);
  return <Modal open onClose={onClose} title="Assign a weekly schedule" footer={<Button disabled={!f.employeeId || !f.templateId || !f.effectiveFrom} onClick={save}>Assign schedule</Button>}>
    <div className="grid gap-3 sm:grid-cols-2">
      <Field label="Employee" className="sm:col-span-2"><Select value={f.employeeId ?? ''} onChange={(e) => setF({ ...f, employeeId: e.target.value })} placeholder="Choose employee" options={(employees.data?.data ?? []).map((e: any) => ({ value: e._id, label: `${e.name} (${e.employeeNo})` }))} /></Field>
      <Field label="Shift pattern" className="sm:col-span-2"><Select value={f.templateId ?? ''} onChange={(e) => setF({ ...f, templateId: e.target.value })} placeholder="Choose pattern" options={(templates.data?.data ?? []).filter((t: any) => t.status === 'active').map((t: any) => ({ value: t._id, label: `${t.name}${t.department ? ` · ${t.department}` : ''}` }))} /></Field>
      <Field label="Effective from"><Input type="date" value={f.effectiveFrom} onChange={(e) => setF({ ...f, effectiveFrom: e.target.value })} /></Field>
      <Field label="Effective to" hint="Leave empty for ongoing"><Input type="date" value={f.effectiveTo ?? ''} onChange={(e) => setF({ ...f, effectiveTo: e.target.value })} /></Field>
      <Field label="Notes" className="sm:col-span-2"><Input value={f.notes ?? ''} onChange={(e) => setF({ ...f, notes: e.target.value })} /></Field>
    </div>
    <div className="mt-3"><ErrorBox error={error} /></div>
  </Modal>;
}

export function EmployeeDetailPage() {
  const { id } = useParams();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['employee', id], queryFn: () => api<{ data: any }>(`/hr/employees/${id}`).then((r) => r.data) });
  const schedules = useList(['employee-schedules', id], '/hr/shifts/assignments', { employeeId: id }, Boolean(id));
  const [edit, setEdit] = useState(false);
  const [leave, setLeave] = useState(false);
  const [advance, setAdvance] = useState(false);
  if (!q.data) return <Loading />;
  const e = q.data;
  const refresh = () => qc.invalidateQueries({ queryKey: ['employee', id] });
  return (
    <div className="max-w-5xl">
      <PageHeader title={e.name} subtitle={`${e.employeeNo}${e.jobTitle ? ` · ${e.jobTitle}` : ''}`} actions={<>
        <Button variant="secondary" onClick={() => setLeave(true)}>Record leave</Button>
        <Button variant="secondary" onClick={() => setAdvance(true)}>Salary advance</Button>
        <Button onClick={() => setEdit(true)}>Edit</Button>
      </>} />
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label={e.payType === 'monthly' ? 'Basic salary' : e.payType === 'daily' ? 'Daily rate' : 'Hourly rate'} value={money(e.rateCents)} hint={`Paid by ${e.payMethod}`} />
        <Stat label="Annual leave available" value={`${e.leave.available} days`} hint={`${e.leave.accrued} accrued · ${e.leave.taken} taken${e.leave.pending ? ` · ${e.leave.pending} pending` : ''}`} />
        <Stat label="This month on site" value={`${e.attendance.days} days`} hint={`${e.attendance.hours} hours${e.attendance.clockedIn ? ' · clocked in now' : ''}`} />
        <Stat label="Advances outstanding" value={money(e.advances.filter((a: any) => a.status === 'paid').reduce((s: number, a: any) => s + a.amountCents - a.recoveredCents, 0))} />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Details">
          <dl className="grid grid-cols-2 gap-2 text-sm">
            {[['KRA PIN', e.kraPin], ['National ID', e.idNumber], ['NSSF', e.nssfNo], ['SHA / SHIF', e.shifNo], ['Phone', e.phone], ['Email', e.email], ['Address', e.address], ['M-Pesa', e.mpesaPhone], ['Started', date(e.startDate)], ['Confirmed', e.confirmationDate ? date(e.confirmationDate) : '—'], ['Contract ends', e.contractEndDate ? date(e.contractEndDate) : '—'], ['Employment', e.employmentType], ['Branch', e.branchId || 'Head office / all'], ['Department', e.department], ['Manager', e.manager ? `${e.manager.name} (${e.manager.employeeNo})` : '—'], ['Emergency contact', e.emergencyContact?.name], ['Relationship', e.emergencyContact?.relationship], ['Emergency phone', e.emergencyContact?.phone]].map(([k, v]) => <div key={k}><dt className="text-ink-500">{k}</dt><dd>{v || '—'}</dd></div>)}
          </dl>
          {!e.kraPin && <p className="mt-2 text-xs text-amber-700">Add the KRA PIN before filing PAYE.</p>}
        </Card>
        <Card title="Shift schedule">
          <DataTable rows={schedules.data?.data ?? []} loading={schedules.isLoading} empty="No schedule assigned" columns={[
            { key: 'pattern', header: 'Pattern', render: (a: any) => a.template?.name ?? 'Archived pattern' },
            { key: 'period', header: 'Effective', render: (a: any) => `${date(a.effectiveFrom)} – ${a.effectiveTo ? date(a.effectiveTo) : 'Ongoing'}` },
            { key: 'week', header: 'Weekly pattern', render: (a: any) => (a.template?.days ?? []).filter((d: any) => d.working).map((d: any) => `${WEEKDAYS[d.dayOfWeek].slice(0, 3)} ${d.startTime}–${d.endTime}`).join(', ') },
          ]} />
        </Card>
        <Card title="Payslips">
          <DataTable rows={e.payslips.map((p: any) => ({ ...p, _id: p.runId }))} empty="No payslips yet" columns={[
            { key: 'p', header: 'Month', render: (p: any) => <Link className="underline" to={`/hr/payroll/${p.runId}`}>{p.period}</Link> },
            { key: 'g', header: 'Gross', className: 'num', render: (p: any) => money(p.grossCents) },
            { key: 'n', header: 'Net', className: 'num', render: (p: any) => money(p.netCents) },
            { key: 'x', header: '', render: (p: any) => <Button size="sm" variant="secondary" onClick={() => openPrintable(`/hr/payroll/${p.runId}/payslips?lineId=${p.lineId}`)}><Icon name="printer" className="h-4 w-4" /></Button> },
          ]} />
        </Card>
        <Card title="Leave">
          <DataTable rows={e.leaveRequests} empty="No leave recorded" columns={[
            { key: 't', header: 'Type', render: (l: any) => l.type }, { key: 'd', header: 'Dates', render: (l: any) => `${date(l.from)} – ${date(l.to)}` },
            { key: 'n', header: 'Days', className: 'num', render: (l: any) => l.days }, { key: 's', header: 'Status', render: (l: any) => <StatusBadge status={l.status} /> },
          ]} />
        </Card>
        <Card title="Salary advances">
          <DataTable rows={e.advances} empty="No advances" columns={[
            { key: 'n', header: 'No.', render: (a: any) => a.number }, { key: 'a', header: 'Amount', className: 'num', render: (a: any) => money(a.amountCents) },
            { key: 'r', header: 'Recovered', className: 'num', render: (a: any) => money(a.recoveredCents) }, { key: 's', header: 'Status', render: (a: any) => <StatusBadge status={a.status} /> },
          ]} />
        </Card>
        <Card title="Employment and pay history">
          <div className="space-y-3">
            {(e.history ?? []).flatMap((entry: any) => (entry.changes ?? []).map((change: any, index: number) => ({ ...change, rowId: `${entry._id}-${index}`, effectiveAt: entry.effectiveAt }))).map((change: any) => {
              const label = change.field.replace(/([A-Z])/g, ' $1').replace(/Cents$/, '').replace(/^./, (c: string) => c.toUpperCase());
              const show = (value: unknown) => value == null ? '—' : change.field === 'rateCents' ? money(Number(value)) : String(value);
              return <div key={change.rowId} className="border-b border-line pb-2 text-sm last:border-0"><div className="font-medium">{label}</div><div className="text-ink-500">{show(change.before)} → {show(change.after)} · effective {date(change.effectiveAt)}</div></div>;
            })}
            {!e.history?.length && <p className="text-sm text-ink-500">Changes to pay, job, reporting line and status will appear here.</p>}
          </div>
        </Card>
      </div>
      {edit && <EmployeeEditor employee={e} onClose={() => setEdit(false)} onSaved={() => { setEdit(false); refresh(); }} />}
      {leave && <LeaveModal employeeId={e._id} onClose={() => setLeave(false)} onDone={() => { setLeave(false); refresh(); }} />}
      {advance && <AdvanceModal employee={e} onClose={() => setAdvance(false)} onDone={() => { setAdvance(false); refresh(); }} />}
    </div>
  );
}

function LeaveModal({ employeeId, onClose, onDone }: { employeeId?: string; onClose: () => void; onDone: () => void }) {
  const employees = useList(['employees', 'pick'], '/hr/employees', { status: 'active', limit: 500 }, !employeeId);
  const [f, setF] = useState<any>({ employeeId, type: 'annual', from: '', to: '', reason: '' });
  const [error, setError] = useState<unknown>(null);
  return (
    <Modal open onClose={onClose} title="Record leave" footer={<Button disabled={!f.employeeId || !f.from || !f.to} onClick={() => api('/hr/leave', { body: { ...f, reason: f.reason || undefined, days: f.days ? Number(f.days) : undefined } }).then(onDone).catch(setError)}>Save</Button>}>
      <div className="grid gap-3 sm:grid-cols-2">
        {!employeeId && <Field label="Employee" className="sm:col-span-2"><Select value={f.employeeId ?? ''} onChange={(e) => setF({ ...f, employeeId: e.target.value })} placeholder="Choose…" options={(employees.data?.data ?? []).map((x: any) => ({ value: x._id, label: `${x.name} (${x.employeeNo})` }))} /></Field>}
        <Field label="Type"><Select value={f.type} onChange={(e) => setF({ ...f, type: e.target.value })} options={['annual', 'sick', 'maternity', 'paternity', 'compassionate', 'unpaid'].map((x) => ({ value: x, label: x }))} /></Field>
        <Field label="Days" hint="Empty: counted Monday to Saturday"><Input type="number" value={f.days ?? ''} onChange={(e) => setF({ ...f, days: e.target.value })} /></Field>
        <Field label="From"><Input type="date" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} /></Field>
        <Field label="To"><Input type="date" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} /></Field>
        <Field label="Reason" className="sm:col-span-2"><Input value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} /></Field>
      </div>
      <div className="mt-3"><ErrorBox error={error} /></div>
    </Modal>
  );
}

function AdvanceModal({ employee, onClose, onDone }: { employee?: any; onClose: () => void; onDone: () => void }) {
  const employees = useList(['employees', 'pick'], '/hr/employees', { status: 'active', limit: 500 }, !employee);
  const [f, setF] = useState<any>({ employeeId: employee?._id, amountCents: 0, installmentCents: 0, payMethod: employee?.payMethod === 'mpesa' ? 'mpesa' : 'cash', reason: '' });
  const [error, setError] = useState<unknown>(null);
  return (
    <Modal open onClose={onClose} title="Salary advance" footer={<Button disabled={!f.employeeId || !f.amountCents} onClick={() => api('/hr/advances', { body: { ...f, installmentCents: f.installmentCents || undefined, reason: f.reason || undefined } }).then(onDone).catch(setError)}>Request</Button>}>
      <div className="grid gap-3 sm:grid-cols-2">
        {!employee && <Field label="Employee" className="sm:col-span-2"><Select value={f.employeeId ?? ''} onChange={(e) => setF({ ...f, employeeId: e.target.value })} placeholder="Choose…" options={(employees.data?.data ?? []).map((x: any) => ({ value: x._id, label: `${x.name} (${x.employeeNo})` }))} /></Field>}
        <Field label="Amount"><MoneyInput value={f.amountCents} onChange={(c) => setF({ ...f, amountCents: c ?? 0 })} /></Field>
        <Field label="Recover per month" hint="Empty: all next payroll"><MoneyInput value={f.installmentCents || null} onChange={(c) => setF({ ...f, installmentCents: c ?? 0 })} /></Field>
        <Field label="Pay by"><Select value={f.payMethod} onChange={(e) => setF({ ...f, payMethod: e.target.value })} options={PAY_METHODS} /></Field>
        <Field label="Reason"><Input value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} /></Field>
      </div>
      <p className="mt-2 text-xs text-ink-500">Another person with payroll approval approves the advance before it is paid.</p>
      <div className="mt-3"><ErrorBox error={error} /></div>
    </Modal>
  );
}

// ---------------- leave & advances ----------------

export function LeavePage() {
  const qc = useQueryClient();
  const toast = useToast();
  const { can } = useAuth();
  const [tab, setTab] = useState('leave');
  const [status, setStatus] = useState('pending');
  const leave = useList(['hr-leave'], '/hr/leave', { status: status || undefined });
  const advances = useList(['hr-advances'], '/hr/advances', {});
  const [modal, setModal] = useState<'leave' | 'advance' | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ['hr-leave'] }).then(() => qc.invalidateQueries({ queryKey: ['hr-advances'] }));
  const act = (p: Promise<unknown>, msg: string) => p.then(() => { toast.success(msg); refresh(); }).catch(toast.error);
  return (
    <div>
      <PageHeader title="Leave & advances" actions={<><Button variant="secondary" onClick={() => setModal('advance')}>Salary advance</Button><Button onClick={() => setModal('leave')}>Record leave</Button></>} />
      <Tabs tabs={[{ key: 'leave', label: 'Leave' }, { key: 'advances', label: 'Salary advances' }]} value={tab} onChange={setTab} />
      {tab === 'leave' && <>
        <Select className="mb-3 max-w-xs" value={status} onChange={(e) => setStatus(e.target.value)} options={[{ value: 'pending', label: 'Waiting for approval' }, { value: 'approved', label: 'Approved' }, { value: 'rejected', label: 'Rejected' }, { value: '', label: 'All' }]} />
        <div className="card"><DataTable rows={leave.data?.data} loading={leave.isLoading} empty="No leave" columns={[
          { key: 'e', header: 'Employee', render: (l: any) => <Link className="underline" to={`/hr/employees/${l.employeeId}`}>{l.employee?.name}</Link> },
          { key: 't', header: 'Type', render: (l: any) => l.type }, { key: 'd', header: 'Dates', render: (l: any) => `${date(l.from)} – ${date(l.to)}` },
          { key: 'n', header: 'Days', className: 'num', render: (l: any) => l.days }, { key: 'r', header: 'Reason', render: (l: any) => l.reason ?? '' },
          { key: 's', header: 'Status', render: (l: any) => <StatusBadge status={l.status} /> },
          { key: 'a', header: '', render: (l: any) => l.status === 'pending' && <div className="flex gap-1"><Button size="sm" onClick={() => act(api(`/hr/leave/${l._id}/decide`, { body: { approve: true } }), 'Leave approved')}>Approve</Button><Button size="sm" variant="secondary" onClick={() => act(api(`/hr/leave/${l._id}/decide`, { body: { approve: false } }), 'Leave rejected')}>Reject</Button></div> },
        ]} /></div>
      </>}
      {tab === 'advances' && <div className="card"><DataTable rows={advances.data?.data} loading={advances.isLoading} empty="No advances" columns={[
        { key: 'no', header: 'No.', render: (a: any) => a.number },
        { key: 'e', header: 'Employee', render: (a: any) => a.employee?.name }, { key: 'a', header: 'Amount', className: 'num', render: (a: any) => money(a.amountCents) },
        { key: 'i', header: 'Per month', className: 'num', render: (a: any) => money(a.installmentCents) }, { key: 'o', header: 'Outstanding', className: 'num', render: (a: any) => money(a.outstandingCents) },
        { key: 'm', header: 'Pay by', render: (a: any) => a.payMethod }, { key: 's', header: 'Status', render: (a: any) => <StatusBadge status={a.status} /> },
        { key: 'x', header: '', render: (a: any) => <div className="flex gap-1">
          {a.status === 'requested' && can('payroll.approve') && <><Button size="sm" onClick={() => act(api(`/hr/advances/${a._id}/approve`, { body: { approve: true } }), 'Advance approved')}>Approve</Button><Button size="sm" variant="secondary" onClick={() => act(api(`/hr/advances/${a._id}/approve`, { body: { approve: false } }), 'Advance rejected')}>Reject</Button></>}
          {a.status === 'approved' && !a.payoutId && can('payroll.manage') && <Button size="sm" onClick={() => act(api(`/hr/advances/${a._id}/pay`, { body: {} }), a.payMethod === 'mpesa' ? 'M-Pesa payout created: approve and send it under M-Pesa → Payouts' : 'Advance recorded as paid')}>Pay</Button>}
          {a.payoutId && a.status === 'approved' && <Badge tone="blue">M-Pesa payout pending</Badge>}
        </div> },
      ]} /></div>}
      {modal === 'leave' && <LeaveModal onClose={() => setModal(null)} onDone={() => { setModal(null); refresh(); }} />}
      {modal === 'advance' && <AdvanceModal onClose={() => setModal(null)} onDone={() => { setModal(null); refresh(); }} />}
    </div>
  );
}

// ---------------- attendance ----------------

export function AttendancePage() {
  const { me } = useAuth();
  const toast = useToast();
  const [period, setPeriod] = useState(thisMonth());
  const q = useQuery({ queryKey: ['hr-attendance', period], queryFn: () => api<{ data: any[] }>('/hr/attendance', { query: { period } }).then((r) => r.data) });
  const corrections = useQuery({ queryKey: ['hr-attendance-corrections'], queryFn: () => api<{ data: any[] }>('/hr/attendance/corrections').then((r) => r.data) });
  const qc = useQueryClient();
  const decideCorrection = (id: string, approve: boolean) => api(`/hr/attendance/corrections/${id}/decide`, { body: { approve } }).then(() => { toast.success(approve ? 'Correction approved' : 'Correction rejected'); void qc.invalidateQueries({ queryKey: ['hr-attendance-corrections'] }); void qc.invalidateQueries({ queryKey: ['hr-attendance', period] }); }).catch(toast.error);
  const ref = useRef<HTMLDivElement>(null);
  const rows = q.data ?? [];
  const clockedIn = rows.filter((r) => r.clockedInNow).length;
  const averageRate = rows.length ? Math.round(rows.reduce((sum, r) => sum + (r.attendanceRate ?? 0), 0) / rows.length) : 0;
  return (
    <div>
      <PageHeader title="Attendance" subtitle="Calendar-day attendance remains available. Roster checks flag scheduled days with no clock-in; they do not mark absences or change pay." actions={<div className="flex flex-wrap gap-2"><ReportActions target={ref} title="Attendance" meta={[["Month", period]]} csv={false} /><Button variant="secondary" onClick={() => window.open('/attendance-terminal/', '_blank', 'noopener,noreferrer')}>Open web attendance terminal</Button>{me?.deploymentMode !== 'hq' && <><Button variant="secondary" onClick={() => void download('/hr/attendance/launcher.cmd', 'AfeyPOS-Attendance.cmd').then(() => toast.success('Launcher downloaded. Run it on the Afey POS computer as administrator; it installs the startup service.')).catch(toast.error)}><Icon name="download" className="h-4 w-4" />Install attendance startup app</Button><Button variant="secondary" onClick={() => window.open('http://127.0.0.1:5175', '_blank', 'noopener,noreferrer')}>Open local attendance terminal</Button></>}<Button variant="secondary" onClick={() => void download('/hr/attendance', `attendance-${period}.csv`, { period, format: 'csv' }).catch(toast.error)}><Icon name="download" className="h-4 w-4" />CSV</Button></div>} />
      {me?.deploymentMode !== 'hq' && <div className="mb-4 rounded-lg border border-brand-200 bg-brand-50/50 p-4 text-sm text-ink-700 dark:border-brand-900 dark:bg-brand-950/20 dark:text-ink-200">
        <p className="font-semibold">Local attendance terminal</p>
        <p className="mt-1">The web terminal is also available at <code>/attendance-terminal/</code>. For a dedicated local kiosk, download and run the Windows command file as administrator. It installs an Afey POS Attendance startup task, starts the local terminal on port 5175, and opens it. Card scans and fingerprint matches use this installation's API; branch attendance records sync to head office when the internet returns.</p>
      </div>}
      <Field label="Month" className="mb-3 max-w-xs"><Input type="month" value={period} onChange={(e) => setPeriod(e.target.value)} /></Field>
      <div className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-3"><Stat label="Staff tracked" value={String(rows.length)} /><Stat label="Clocked in now" value={String(clockedIn)} /><Stat label="Average attendance rate" value={`${averageRate}%`} hint="Calendar days elapsed" /></div>
      <div className="card" ref={ref}><DataTable rows={rows.map((r) => ({ ...r, id: r.employeeNo }))} loading={q.isLoading} empty="Only employees linked to a staff login have attendance" columns={[
        { key: 'no', header: 'No.', render: (r: any) => r.employeeNo }, { key: 'n', header: 'Name', render: (r: any) => r.name },
        { key: 'd', header: 'Attendance count', className: 'num', render: (r: any) => r.attendanceCount },
        { key: 'rate', header: 'Rate', className: 'num', render: (r: any) => <Badge tone={r.attendanceRate >= 80 ? 'green' : r.attendanceRate >= 50 ? 'amber' : 'red'}>{r.attendanceRate}%</Badge> },
        { key: 'rostered', header: 'Rostered days', className: 'num', render: (r: any) => r.scheduledDays || '—' },
        { key: 'missing', header: 'No clock-in on roster', className: 'num', render: (r: any) => r.scheduledDays ? <Badge tone={r.missingPunchDays ? 'amber' : 'green'}>{r.missingPunchDays}</Badge> : '—' },
        { key: 'leave', header: 'Approved leave', className: 'num', render: (r: any) => r.approvedLeaveDays || '—' },
        { key: 'roster-rate', header: 'Roster match', className: 'num', render: (r: any) => r.scheduledAttendanceRate == null ? '—' : `${r.scheduledAttendanceRate}%` },
        { key: 'h', header: 'Completed hours', className: 'num', render: (r: any) => r.hoursWorked },
        { key: 'c', header: 'Now', render: (r: any) => (r.clockedInNow ? <Badge tone="green">clocked in</Badge> : '') },
      ]} /></div>
      <div className="mt-4"><Card title="Attendance corrections awaiting review"><DataTable rows={corrections.data ?? []} loading={corrections.isLoading} empty="No pending corrections" columns={[
        { key: 'employee', header: 'Employee', render: (r: any) => `${r.employee?.name ?? 'Employee'} · ${r.employee?.employeeNo ?? ''}` },
        { key: 'action', header: 'Change', render: (r: any) => `${r.action === 'add' ? `Add ${r.kind === 'clock_in' ? 'clock-in' : 'clock-out'}` : 'Void existing punch'}${r.at ? ` · ${date(r.at)}` : ''}` },
        { key: 'reason', header: 'Reason', render: (r: any) => r.reason },
        { key: 'requester', header: 'Requested by', render: (r: any) => r.requestedByName ?? '—' },
        { key: 'decision', header: '', render: (r: any) => <div className="flex gap-1"><Button size="sm" onClick={() => decideCorrection(r._id, true)}>Approve</Button><Button size="sm" variant="secondary" onClick={() => decideCorrection(r._id, false)}>Reject</Button></div> },
      ]} /></Card></div>
    </div>
  );
}

// ---------------- payroll ----------------

export function PayrollPage() {
  const nav = useNavigate();
  const locs = useLocations();
  const list = useQuery({ queryKey: ['payroll'], queryFn: () => api<{ data: any[] }>('/hr/payroll').then((r) => r.data) });
  const [create, setCreate] = useState<{ period: string; branchId: string } | null>(null);
  const [error, setError] = useState<unknown>(null);
  return (
    <div>
      <PageHeader title="Payroll" subtitle="PAYE, SHIF, NSSF and Housing Levy are calculated for you" actions={<Button onClick={() => setCreate({ period: lastMonth(), branchId: '' })}><Icon name="plus" className="h-4 w-4" />Run payroll</Button>} />
      <div className="card"><DataTable rows={list.data} loading={list.isLoading} empty="No payroll yet" onRowClick={(r: any) => nav(`/hr/payroll/${r._id}`)} columns={[
        { key: 'n', header: 'Payroll', render: (r: any) => r.number }, { key: 'p', header: 'Month', render: (r: any) => r.period },
        { key: 'b', header: 'Branch', render: (r: any) => locs.data?.branches.find((b) => b._id === r.branchId)?.name ?? 'All' },
        { key: 'e', header: 'Staff', className: 'num', render: (r: any) => r.totals?.employees }, { key: 'g', header: 'Gross', className: 'num', render: (r: any) => money(r.totals?.grossCents) },
        { key: 'net', header: 'Net pay', className: 'num', render: (r: any) => money(r.totals?.netCents) }, { key: 's', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
      ]} /></div>
      {create && (
        <Modal open onClose={() => setCreate(null)} title="Run payroll" footer={<Button onClick={() => api<{ data: any }>('/hr/payroll', { body: { period: create.period, branchId: create.branchId || undefined } }).then((r) => nav(`/hr/payroll/${r.data._id}`)).catch(setError)}>Calculate</Button>}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Month"><Input type="month" value={create.period} onChange={(e) => setCreate({ ...create, period: e.target.value })} /></Field>
            {(locs.data?.branches.length ?? 0) > 1 && <Field label="Branch"><Select value={create.branchId} onChange={(e) => setCreate({ ...create, branchId: e.target.value })} placeholder="All employees" options={(locs.data?.branches ?? []).map((b) => ({ value: b._id, label: b.name }))} /></Field>}
          </div>
          <p className="mt-2 text-xs text-ink-500">Daily and hourly staff are paid for the days and hours they clocked in; you can adjust each payslip before approval.</p>
          <div className="mt-3"><ErrorBox error={error} /></div>
        </Modal>
      )}
    </div>
  );
}

export function PayrollRunPage() {
  const { id } = useParams();
  const toast = useToast();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const { can, has } = useAuth();
  const q = useQuery({ queryKey: ['payroll', id], queryFn: () => api<{ data: any }>(`/hr/payroll/${id}`).then((r) => r.data) });
  const ref = useRef<HTMLDivElement>(null);
  const [line, setLine] = useState<any>(null);
  if (!q.data) return <Loading />;
  const run = q.data;
  const t = run.totals ?? {};
  const refresh = () => qc.invalidateQueries({ queryKey: ['payroll'] });
  const act = (p: Promise<any>, msg: string | ((r: any) => string)) => p.then((r) => { toast.success(typeof msg === 'string' ? msg : msg(r)); refresh(); }).catch(toast.error);
  const payoutStatus = (pid: string) => run.payouts?.find((p: any) => p._id === pid)?.status;
  return (
    <div ref={ref}>
      <PageHeader title={`Payroll ${run.period}`} subtitle={`${run.number} · prepared by ${run.preparedByName ?? '—'}${run.approvedByName ? ` · approved by ${run.approvedByName}` : ''}`} actions={<>
        <ReportActions target={ref} title={`Payroll ${run.period}`} subtitle={run.number} meta={[['Status', run.status], ['Prepared by', run.preparedByName ?? '—'], ...(run.approvedByName ? [['Approved by', run.approvedByName] as [string, string]] : [])]} orientation="landscape" />
        <Button variant="secondary" onClick={() => openPrintable(`/hr/payroll/${run._id}/payslips`)}><Icon name="printer" className="h-4 w-4" />Payslips</Button>
        <Button variant="secondary" onClick={() => download(`/hr/payroll/${run._id}/statutory`, `statutory-${run.period}.csv`, { format: 'csv' })}><Icon name="download" className="h-4 w-4" />PAYE / SHIF / NSSF</Button>
        {run.lines.some((l: any) => l.payMethod === 'bank') && <Button variant="secondary" onClick={() => download(`/hr/payroll/${run._id}/bank-file`, `bank-${run.period}.csv`)}>Bank file</Button>}
        {run.status === 'draft' && <Button variant="secondary" onClick={() => act(api(`/hr/payroll/${run._id}/recalculate`, { body: {} }), 'Recalculated')}>Recalculate</Button>}
        {run.status === 'draft' && can('payroll.approve') && <Button onClick={async () => { if (await confirm({ title: 'Approve payroll?', message: `Net pay ${money(t.netCents)} for ${t.employees} employees. Advance recoveries are booked.`, confirmLabel: 'Approve' })) act(api(`/hr/payroll/${run._id}/approve`, { body: {} }), 'Payroll approved'); }}>Approve</Button>}
        {run.status === 'approved' && has('mpesa') && run.lines.some((l: any) => l.payMethod === 'mpesa' && !l.payoutId) && <Button onClick={() => act(api(`/hr/payroll/${run._id}/mpesa-payouts`, { body: {} }), (r) => `${r.data.created} M-Pesa payouts created; approve and send them under M-Pesa → Payouts${r.data.skipped.length ? ` (${r.data.skipped.join('; ')})` : ''}`)}>Pay by M-Pesa</Button>}
        {run.status === 'approved' && <Button variant="secondary" onClick={() => act(api(`/hr/payroll/${run._id}/mark-paid`, { body: {} }), 'Bank and cash salaries recorded as paid')}>Mark bank / cash paid</Button>}
        {['draft', 'approved'].includes(run.status) && can('payroll.approve') && <Button variant="ghost" onClick={async () => { if (await confirm({ title: 'Cancel this payroll?', message: 'Recovered advances are given back.', confirmLabel: 'Cancel payroll', danger: true })) act(api(`/hr/payroll/${run._id}/cancel`, { body: {} }), 'Payroll cancelled'); }}>Cancel</Button>}
      </>} />
      <div className="mb-4 flex items-center gap-2"><StatusBadge status={run.status} /><span className="text-xs text-ink-500">{run.rules}</span></div>
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-3 2xl:grid-cols-5">
        <Stat label="Gross pay" value={money(t.grossCents)} hint={`${t.employees} employees`} />
        <Stat label="Net pay" value={money(t.netCents)} />
        <Stat label="PAYE" value={money(t.payeCents)} hint="File on iTax by the 9th" />
        <Stat label="NSSF + SHIF + levy" value={money((t.nssfCents ?? 0) + (t.nssfEmployerCents ?? 0) + (t.shifCents ?? 0) + (t.ahlCents ?? 0) + (t.ahlEmployerCents ?? 0))} hint="Employee and employer shares" />
        <Stat label="Total employer cost" value={money(t.employerCostCents)} />
      </div>
      <div className="card"><DataTable rows={run.lines} onRowClick={run.status === 'draft' ? (l: any) => setLine(l) : undefined} columns={[
        { key: 'n', header: 'Employee', render: (l: any) => <div><div className="font-medium">{l.name}</div><div className="text-xs text-ink-500">{l.employeeNo}{l.payType !== 'monthly' ? ` · ${l.payType === 'daily' ? `${l.daysWorked ?? 0} days` : `${l.hoursWorked ?? 0} h`}` : ''}</div></div> },
        { key: 'g', header: 'Gross', className: 'num', render: (l: any) => money(l.grossCents) },
        { key: 'ns', header: 'NSSF', className: 'num', render: (l: any) => money(l.nssfCents) },
        { key: 'sh', header: 'SHIF', className: 'num', render: (l: any) => money(l.shifCents) },
        { key: 'ah', header: 'Levy', className: 'num', render: (l: any) => money(l.ahlCents) },
        { key: 'pa', header: 'PAYE', className: 'num', render: (l: any) => money(l.payeCents) },
        { key: 'o', header: 'Other', className: 'num', render: (l: any) => money((l.deductions ?? []).reduce((s: number, d: any) => s + d.amountCents, 0) + (l.advanceRecoveryCents ?? 0)) },
        { key: 'net', header: 'Net pay', className: 'num font-semibold', render: (l: any) => money(l.netCents) },
        { key: 'm', header: 'Paid', render: (l: any) => (l.paid ? <Badge tone="green">paid</Badge> : l.payoutId ? <Badge tone="blue">M-Pesa {payoutStatus(l.payoutId) ?? ''}</Badge> : l.payMethod) },
        { key: 'x', header: '', render: (l: any) => <Button size="sm" variant="ghost" onClick={(e) => { e.stopPropagation(); openPrintable(`/hr/payroll/${run._id}/payslips?lineId=${l._id}`); }}><Icon name="printer" className="h-4 w-4" /></Button> },
      ]} /></div>
      {run.status === 'draft' && <p className="mt-2 text-xs text-ink-500">Click an employee to enter days, hours, overtime, a bonus or one-off items.</p>}
      {line && <LineEditor runId={run._id} line={line} onClose={() => setLine(null)} onSaved={() => { setLine(null); refresh(); }} />}
    </div>
  );
}

function LineEditor({ runId, line, onClose, onSaved }: { runId: string; line: any; onClose: () => void; onSaved: () => void }) {
  const input = line.input ?? {};
  const [f, setF] = useState<any>({ daysWorked: input.daysWorked ?? line.daysWorked ?? '', hoursWorked: input.hoursWorked ?? line.hoursWorked ?? '', overtimeCents: input.overtimeCents ?? 0, bonusCents: input.bonusCents ?? 0, extraAllowances: input.extraAllowances ?? [], extraDeductions: input.extraDeductions ?? [], holdAdvance: Boolean(input.holdAdvance) });
  const [error, setError] = useState<unknown>(null);
  const save = () => api(`/hr/payroll/${runId}/lines/${line._id}`, { method: 'PATCH', body: {
    ...(line.payType === 'daily' && f.daysWorked !== '' ? { daysWorked: Number(f.daysWorked) } : {}), ...(line.payType === 'hourly' && f.hoursWorked !== '' ? { hoursWorked: Number(f.hoursWorked) } : {}),
    overtimeCents: f.overtimeCents, bonusCents: f.bonusCents, extraAllowances: f.extraAllowances.filter((x: any) => x.name), extraDeductions: f.extraDeductions.filter((x: any) => x.name), holdAdvance: f.holdAdvance,
  } }).then(onSaved).catch(setError);
  return (
    <Modal open onClose={onClose} title={`${line.name}: ${money(line.netCents)} net`} size="lg" footer={<Button onClick={save}>Recalculate payslip</Button>}>
      <div className="grid gap-3 sm:grid-cols-2">
        {line.payType === 'daily' && <Field label="Days worked"><Input type="number" value={f.daysWorked} onChange={(e) => setF({ ...f, daysWorked: e.target.value })} /></Field>}
        {line.payType === 'hourly' && <Field label="Hours worked"><Input type="number" value={f.hoursWorked} onChange={(e) => setF({ ...f, hoursWorked: e.target.value })} /></Field>}
        <Field label="Overtime"><MoneyInput value={f.overtimeCents} onChange={(c) => setF({ ...f, overtimeCents: c ?? 0 })} /></Field>
        <Field label="Bonus"><MoneyInput value={f.bonusCents} onChange={(c) => setF({ ...f, bonusCents: c ?? 0 })} /></Field>
        <ItemsEditor label="One-off allowances this month" items={f.extraAllowances} onChange={(v) => setF({ ...f, extraAllowances: v })} taxable />
        <ItemsEditor label="One-off deductions this month" items={f.extraDeductions} onChange={(v) => setF({ ...f, extraDeductions: v })} />
        {line.advanceRecoveryCents > 0 || f.holdAdvance ? <Checkbox label="Skip salary advance recovery this month" checked={f.holdAdvance} onChange={(v) => setF({ ...f, holdAdvance: v })} /> : null}
      </div>
      <div className="mt-3"><ErrorBox error={error} /></div>
    </Modal>
  );
}

export function MyWorkPage() {
  const toast = useToast();
  const qc = useQueryClient();
  const work = useQuery({ queryKey: ['my-work'], queryFn: () => api<{ data: any }>('/hr/me').then((r) => r.data) });
  const [leaveOpen, setLeaveOpen] = useState(false);
  const [correctionOpen, setCorrectionOpen] = useState(false);
  const [advanceOpen, setAdvanceOpen] = useState(false);
  const [loanOpen, setLoanOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<unknown>(null);
  const [leave, setLeave] = useState<any>({ type: 'annual', from: '', to: '', reason: '' });
  const [punch, setPunch] = useState<any>({ kind: 'clock_in', at: '', reason: '' });
  const [advance, setAdvance] = useState<any>({ amount: '', installment: '', payMethod: 'cash', reason: '' });
  const [loan, setLoan] = useState<any>({ amount: '', installment: '', payMethod: 'cash', reason: '' });
  if (!work.data) return <Loading />;
  const d = work.data;
  const profile = d.profile;
  const refresh = () => qc.invalidateQueries({ queryKey: ['my-work'] });
  const send = async (path: string, body: unknown, success: string) => {
    setBusy(true); setFormError(null);
    try { await api(path, { body }); toast.success(success); setLeaveOpen(false); setCorrectionOpen(false); setAdvanceOpen(false); setLoanOpen(false); refresh(); }
    catch (err) { setFormError(err); }
    finally { setBusy(false); }
  };
  const clock = async () => {
    setBusy(true);
    const submit = async (coordinates?: { latitude: number; longitude: number }) => {
      try { const result = await api<{ data: { kind: string } }>('/hr/me/clock', { body: coordinates ?? {} }); toast.success(result.data.kind === 'clock_in' ? 'Clocked in' : 'Clocked out'); refresh(); }
      catch (err) { toast.error(err); }
      finally { setBusy(false); }
    };
    if (!navigator.geolocation) { await submit(); return; }
    navigator.geolocation.getCurrentPosition((p) => void submit({ latitude: p.coords.latitude, longitude: p.coords.longitude }), () => void submit(), { enableHighAccuracy: false, timeout: 7000, maximumAge: 120_000 });
  };
  return <div>
    <PageHeader title="My work" subtitle={`${profile.name} · ${profile.employeeNo}${profile.jobTitle ? ` · ${profile.jobTitle}` : ''}`} actions={<Button loading={busy} onClick={clock}>{d.attendance?.summary?.open ? 'Clock out' : 'Clock in'}</Button>} />
    <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Stat label="Annual leave available" value={`${d.leave.available} days`} hint={`${d.leave.pending} days pending`} />
      <Stat label="Hours this month" value={`${d.attendance?.summary?.hours ?? 0}`} hint={`${d.attendance?.summary?.days ?? 0} days with a punch`} />
      <Stat label="Clock status" value={d.attendance?.summary?.open ? 'On shift' : 'Off shift'} />
      <Stat label="Current schedule" value={d.schedules?.[0]?.templateSnapshot?.name ?? 'No schedule assigned'} />
    </div>
    <div className="mb-4 flex flex-wrap gap-2">
      <Button variant="secondary" onClick={() => { setLeave({ type: 'annual', from: '', to: '', reason: '' }); setLeaveOpen(true); }}>Apply for leave</Button>
      <Button variant="secondary" onClick={() => { setPunch({ kind: 'clock_in', at: new Date().toISOString().slice(0, 16), reason: '' }); setCorrectionOpen(true); }}>Request punch correction</Button>
      <Button variant="secondary" onClick={() => { setAdvance({ amount: '', installment: '', payMethod: 'cash', reason: '' }); setAdvanceOpen(true); }}>Request advance</Button>
      <Button variant="secondary" onClick={() => { setLoan({ amount: '', installment: '', payMethod: 'cash', reason: '' }); setLoanOpen(true); }}>Request loan</Button>
    </div>
      <div className="grid gap-4 xl:grid-cols-2">
      <Card title="Recent attendance"><DataTable rows={d.attendance?.events ?? []} empty="No attendance recorded this month" columns={[
        { key: 'at', header: 'Date and time', render: (r: any) => date(r.at) }, { key: 'kind', header: 'Event', render: (r: any) => r.kind === 'clock_in' ? 'Clock in' : 'Clock out' }, { key: 'method', header: 'Method', render: (r: any) => r.method ?? 'Terminal' },
      ]} /></Card>
      <Card title="Leave requests"><DataTable rows={d.leaveRequests ?? []} empty="No leave requests yet" columns={[
        { key: 'range', header: 'Dates', render: (r: any) => `${date(r.from)} – ${date(r.to)}` }, { key: 'type', header: 'Type', render: (r: any) => r.type }, { key: 'days', header: 'Days', render: (r: any) => r.days }, { key: 'status', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
      ]} /></Card>
      <Card title="Payslips"><DataTable rows={d.payslips ?? []} empty="Approved payslips will appear here" columns={[
        { key: 'period', header: 'Period', render: (r: any) => r.period }, { key: 'gross', header: 'Gross', className: 'num', render: (r: any) => money(r.grossCents) }, { key: 'net', header: 'Net pay', className: 'num', render: (r: any) => money(r.netCents) }, { key: 'print', header: '', render: (r: any) => <Button size="sm" variant="secondary" onClick={() => openPrintable(`/hr/me/payslips/${r.runId}`)}>View</Button> },
      ]} /></Card>
      <Card title="Advances and loans"><DataTable rows={[...(d.advances ?? []).map((x: any) => ({ ...x, kind: 'Advance', outstandingCents: x.amountCents - x.recoveredCents })), ...(d.loans ?? []).map((x: any) => ({ ...x, kind: 'Loan', outstandingCents: x.principalCents - x.repaidCents }))]} empty="No advances or loans" columns={[
        { key: 'number', header: 'Reference', render: (r: any) => `${r.kind} ${r.number}` }, { key: 'amount', header: 'Amount', className: 'num', render: (r: any) => money(r.amountCents ?? r.principalCents) }, { key: 'balance', header: 'Balance', className: 'num', render: (r: any) => money(r.outstandingCents) }, { key: 'status', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
      ]} /></Card>
      <Card title="Assigned assets"><DataTable rows={d.assets ?? []} empty="No assets assigned" columns={[
        { key: 'name', header: 'Asset', render: (r: any) => r.name }, { key: 'category', header: 'Type', render: (r: any) => r.category }, { key: 'serial', header: 'Serial number', render: (r: any) => r.serialNumber ?? '—' }, { key: 'condition', header: 'Condition', render: (r: any) => r.condition },
      ]} /></Card>
      <Card title="Approved overtime"><DataTable rows={(d.requests ?? []).filter((r: any) => r.type === 'overtime')} empty="No overtime requests yet" columns={[
        { key: 'when', header: 'Date', render: (r: any) => date(r.effectiveAt) }, { key: 'hours', header: 'Hours', render: (r: any) => r.hours ?? '—' }, { key: 'amount', header: 'Approved pay', className: 'num', render: (r: any) => r.status === 'approved' ? money(r.amountCents) : '—' }, { key: 'status', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
      ]} /></Card>
      <Card title="Performance reviews"><DataTable rows={d.reviews ?? []} empty="Submitted reviews will appear here" columns={[
        { key: 'range', header: 'Period', render: (r: any) => `${date(r.periodStart)} – ${date(r.periodEnd)}` }, { key: 'feedback', header: 'Feedback', render: (r: any) => r.feedback || '—' }, { key: 'ack', header: '', render: (r: any) => r.status === 'submitted' && <Button size="sm" variant="secondary" onClick={() => api(`/hr/me/reviews/${r._id}/acknowledge`, { body: {} }).then(refresh).catch(toast.error)}>Acknowledge</Button> },
      ]} /></Card>
      <Card title="Company announcements"><div className="space-y-3">{(d.announcements ?? []).length ? d.announcements.map((a: any) => <article key={a._id} className="rounded border border-ink-100 p-3 dark:border-ink-800"><h3 className="font-semibold">{a.title}</h3><p className="mt-1 whitespace-pre-wrap text-sm text-ink-600 dark:text-ink-300">{a.body}</p></article>) : <p className="text-sm text-ink-500">No current announcements.</p>}</div></Card>
      <Card title="Training"><DataTable rows={d.training ?? []} empty="No training assigned" columns={[
        { key: 'course', header: 'Course', render: (r: any) => String(r.courseId) }, { key: 'due', header: 'Due', render: (r: any) => r.dueAt ? date(r.dueAt) : '—' }, { key: 'status', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
      ]} /></Card>
    </div>
    {leaveOpen && <Modal open onClose={() => setLeaveOpen(false)} title="Apply for leave" footer={<Button loading={busy} disabled={!leave.from || !leave.to} onClick={() => void send('/hr/me/leave', { ...leave, reason: leave.reason || undefined }, 'Leave request submitted')}>Submit request</Button>}>
      <div className="grid gap-3 sm:grid-cols-2"><Field label="Leave type"><Select value={leave.type} onChange={(e) => setLeave({ ...leave, type: e.target.value })} options={['annual', 'sick', 'maternity', 'paternity', 'compassionate', 'unpaid'].map((x) => ({ value: x, label: x[0]!.toUpperCase() + x.slice(1) }))} /></Field><Field label="Reason"><Input value={leave.reason} onChange={(e) => setLeave({ ...leave, reason: e.target.value })} /></Field><Field label="From"><Input type="date" value={leave.from} onChange={(e) => setLeave({ ...leave, from: e.target.value })} /></Field><Field label="To"><Input type="date" value={leave.to} onChange={(e) => setLeave({ ...leave, to: e.target.value })} /></Field></div><ErrorBox error={formError} />
    </Modal>}
    {correctionOpen && <Modal open onClose={() => setCorrectionOpen(false)} title="Request attendance correction" footer={<Button loading={busy} disabled={!punch.at || punch.reason.trim().length < 8} onClick={() => void send('/hr/me/corrections', { action: 'add', kind: punch.kind, at: new Date(punch.at).toISOString(), reason: punch.reason }, 'Correction sent for manager review')}>Submit</Button>}>
      <div className="grid gap-3 sm:grid-cols-2"><Field label="Punch"><Select value={punch.kind} onChange={(e) => setPunch({ ...punch, kind: e.target.value })} options={[{ value: 'clock_in', label: 'Clock in' }, { value: 'clock_out', label: 'Clock out' }]} /></Field><Field label="Date and time"><Input type="datetime-local" value={punch.at} onChange={(e) => setPunch({ ...punch, at: e.target.value })} /></Field><Field label="Reason"><Input value={punch.reason} onChange={(e) => setPunch({ ...punch, reason: e.target.value })} /></Field></div><ErrorBox error={formError} />
    </Modal>}
    {advanceOpen && <Modal open onClose={() => setAdvanceOpen(false)} title="Request salary advance" footer={<Button loading={busy} disabled={!advance.amount || advance.reason.trim().length < 3} onClick={() => void send('/hr/me/advance', { amountCents: Math.round(Number(advance.amount) * 100), installmentCents: advance.installment ? Math.round(Number(advance.installment) * 100) : undefined, payMethod: advance.payMethod, reason: advance.reason }, 'Advance request submitted')}>Submit</Button>}>
      <div className="grid gap-3 sm:grid-cols-2"><Field label="Amount (KES)"><Input type="number" min="1" value={advance.amount} onChange={(e) => setAdvance({ ...advance, amount: e.target.value })} /></Field><Field label="Monthly instalment (KES)"><Input type="number" min="1" value={advance.installment} onChange={(e) => setAdvance({ ...advance, installment: e.target.value })} /></Field><Field label="Reason"><Input value={advance.reason} onChange={(e) => setAdvance({ ...advance, reason: e.target.value })} /></Field></div><ErrorBox error={formError} />
    </Modal>}
    {loanOpen && <Modal open onClose={() => setLoanOpen(false)} title="Request employee loan" footer={<Button loading={busy} disabled={!loan.amount || !loan.installment || loan.reason.trim().length < 8} onClick={() => void send('/hr/me/loan', { principalCents: Math.round(Number(loan.amount) * 100), installmentCents: Math.round(Number(loan.installment) * 100), payMethod: loan.payMethod, reason: loan.reason }, 'Loan request submitted')}>Submit</Button>}>
      <div className="grid gap-3 sm:grid-cols-2"><Field label="Loan amount (KES)"><Input type="number" min="1" value={loan.amount} onChange={(e) => setLoan({ ...loan, amount: e.target.value })} /></Field><Field label="Monthly instalment (KES)"><Input type="number" min="1" value={loan.installment} onChange={(e) => setLoan({ ...loan, installment: e.target.value })} /></Field><Field label="Reason"><Input value={loan.reason} onChange={(e) => setLoan({ ...loan, reason: e.target.value })} /></Field></div><ErrorBox error={formError} />
    </Modal>}
  </div>;
}

export function HROperationsPage({ feature }: { feature: 'recruitment' | 'performance' | 'assets' | 'training' | 'settings' }) {
  const toast = useToast();
  const qc = useQueryClient();
  const { can } = useAuth();
  const locs = useLocations();
  const employees = useList(['hr', 'employee-picker'], '/hr/employees', { status: 'active', limit: 500 }, feature !== 'settings');
  const vacancyQ = useQuery({ queryKey: ['hr-vacancies'], queryFn: () => api<{ data: any[] }>('/hr/vacancies').then((r) => r.data), enabled: feature === 'recruitment' });
  const applicantQ = useQuery({ queryKey: ['hr-applicants'], queryFn: () => api<{ data: any[] }>('/hr/applicants').then((r) => r.data), enabled: feature === 'recruitment' });
  const reviewQ = useQuery({ queryKey: ['hr-reviews'], queryFn: () => api<{ data: any[] }>('/hr/reviews').then((r) => r.data), enabled: feature === 'performance' });
  const assetQ = useQuery({ queryKey: ['hr-assets'], queryFn: () => api<{ data: any[] }>('/hr/assets').then((r) => r.data), enabled: feature === 'assets' });
  const trainingQ = useQuery({ queryKey: ['hr-training'], queryFn: () => api<{ data: any }>('/hr/training').then((r) => r.data), enabled: feature === 'training' });
  const modulesQ = useQuery({ queryKey: ['hr-modules'], queryFn: () => api<{ data: any[] }>('/hr/modules').then((r) => r.data), enabled: feature === 'settings' });
  const rulesQ = useQuery({ queryKey: ['hr-payroll-rules'], queryFn: () => api<any>('/hr/payroll/rules').then((r) => r), enabled: feature === 'settings' && can('payroll.manage') });
  const [form, setForm] = useState<any>({});
  const [rulesText, setRulesText] = useState('');
  const [sourceNote, setSourceNote] = useState('');
  const [ruleFrom, setRuleFrom] = useState(thisMonth());
  const [ruleTo, setRuleTo] = useState('');
  const [error, setError] = useState<unknown>(null);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['hr-vacancies'] }); void qc.invalidateQueries({ queryKey: ['hr-applicants'] });
    void qc.invalidateQueries({ queryKey: ['hr-reviews'] }); void qc.invalidateQueries({ queryKey: ['hr-assets'] });
    void qc.invalidateQueries({ queryKey: ['hr-training'] }); void qc.invalidateQueries({ queryKey: ['hr-modules'] });
  };
  const run = async (path: string, body: unknown, success: string, method = 'POST') => {
    setError(null);
    try { await api(path, { method, body }); toast.success(success); setForm({}); refresh(); }
    catch (err) { setError(err); }
  };
  const title: Record<typeof feature, string> = { recruitment: 'Recruitment', performance: 'Performance', assets: 'Employee assets', training: 'Training and certification', settings: 'HR settings' };
  return <div>
    <PageHeader title={title[feature]} subtitle="Manage employee programs and keep an auditable record of decisions." />
    {feature === 'recruitment' && <div className="space-y-4">
      <Card title="Open a vacancy"><div className="grid gap-3 sm:grid-cols-2"><Field label="Role"><Input value={form.title ?? ''} onChange={(e) => setForm({ ...form, title: e.target.value })} /></Field><Field label="Department"><Input value={form.department ?? ''} onChange={(e) => setForm({ ...form, department: e.target.value })} /></Field><Field label="Branch"><Select value={form.branchId ?? ''} onChange={(e) => setForm({ ...form, branchId: e.target.value })} options={(locs.data?.branches ?? []).map((b: any) => ({ value: b._id, label: b.name }))} placeholder="All branches" /></Field><Field label="Description and requirements"><Input value={form.description ?? ''} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Field></div><Button className="mt-3" disabled={!form.title} onClick={() => void run('/hr/vacancies', { ...form, branchId: form.branchId || undefined }, 'Vacancy created')}>Create vacancy</Button></Card>
      <Card title="Record an applicant"><div className="grid gap-3 sm:grid-cols-2"><Field label="Name"><Input value={form.applicantName ?? ''} onChange={(e) => setForm({ ...form, applicantName: e.target.value })} /></Field><Field label="Email"><Input value={form.email ?? ''} onChange={(e) => setForm({ ...form, email: e.target.value })} /></Field><Field label="Phone"><Input value={form.phone ?? ''} onChange={(e) => setForm({ ...form, phone: e.target.value })} /></Field><Field label="Vacancy"><Select value={form.vacancyId ?? ''} onChange={(e) => setForm({ ...form, vacancyId: e.target.value })} options={(vacancyQ.data ?? []).map((v: any) => ({ value: v._id, label: v.title }))} placeholder="General application" /></Field></div><Button className="mt-3" disabled={!form.applicantName} onClick={() => void run('/hr/applicants', { name: form.applicantName, email: form.email || undefined, phone: form.phone || undefined, vacancyId: form.vacancyId || undefined }, 'Applicant added')}>Add applicant</Button></Card>
      <Card title="Vacancies"><DataTable rows={vacancyQ.data ?? []} loading={vacancyQ.isLoading} empty="No vacancies" columns={[{ key: 'title', header: 'Role', render: (r: any) => r.title }, { key: 'dept', header: 'Department', render: (r: any) => r.department ?? '—' }, { key: 'status', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> }, { key: 'close', header: '', render: (r: any) => r.status === 'open' && <Button size="sm" variant="secondary" onClick={() => void run(`/hr/vacancies/${r._id}`, { status: 'closed' }, 'Vacancy closed', 'PATCH')}>Close</Button> }]} /></Card>
      <Card title="Applicants"><DataTable rows={applicantQ.data ?? []} loading={applicantQ.isLoading} empty="No applicants" columns={[{ key: 'name', header: 'Candidate', render: (r: any) => <div>{r.name}<div className="text-xs text-ink-500">{r.email ?? r.phone ?? ''}</div></div> }, { key: 'role', header: 'Vacancy', render: (r: any) => r.vacancyTitle ?? 'General' }, { key: 'stage', header: 'Stage', render: (r: any) => <Select aria-label="Applicant stage" value={r.stage} onChange={(e) => void run(`/hr/applicants/${r._id}`, { stage: e.target.value }, 'Candidate stage updated', 'PATCH')} options={['applied', 'screening', 'interview', 'offer', 'hired', 'rejected'].map((s) => ({ value: s, label: s }))} /> }, { key: 'hire', header: '', render: (r: any) => !['hired', 'rejected'].includes(r.stage) && <Button size="sm" onClick={() => void run(`/hr/applicants/${r._id}/hire`, { name: r.name, email: r.email, phone: r.phone, rateCents: 0, payType: 'monthly', payMethod: 'cash', employmentType: 'permanent' }, 'Employee record created')}>Hire</Button> }]} /></Card>
    </div>}
    {feature === 'performance' && <div className="space-y-4"><Card title="Create a performance review"><div className="grid gap-3 sm:grid-cols-2"><Field label="Employee"><Select value={form.employeeId ?? ''} onChange={(e) => setForm({ ...form, employeeId: e.target.value })} options={(employees.data?.data ?? []).map((e: any) => ({ value: e._id, label: `${e.name} · ${e.employeeNo}` }))} placeholder="Choose employee" /></Field><Field label="Review start"><Input type="date" value={form.periodStart ?? ''} onChange={(e) => setForm({ ...form, periodStart: e.target.value })} /></Field><Field label="Review end"><Input type="date" value={form.periodEnd ?? ''} onChange={(e) => setForm({ ...form, periodEnd: e.target.value })} /></Field><Field label="Goal / KPI"><Input value={form.target ?? ''} onChange={(e) => setForm({ ...form, target: e.target.value })} /></Field><Field label="Rating (1–5)"><Input type="number" min="1" max="5" value={form.rating ?? ''} onChange={(e) => setForm({ ...form, rating: e.target.value })} /></Field><Field label="Supervisor feedback"><Input value={form.feedback ?? ''} onChange={(e) => setForm({ ...form, feedback: e.target.value })} /></Field><Field label="Recommendation"><Select value={form.recommendation ?? 'none'} onChange={(e) => setForm({ ...form, recommendation: e.target.value })} options={['none', 'development', 'promotion', 'disciplinary_review'].map((x) => ({ value: x, label: x.replace('_', ' ') }))} /></Field></div><Button className="mt-3" disabled={!form.employeeId || !form.periodStart || !form.periodEnd} onClick={() => void run('/hr/reviews', { employeeId: form.employeeId, periodStart: form.periodStart, periodEnd: form.periodEnd, feedback: form.feedback || undefined, recommendation: form.recommendation || 'none', targets: form.target ? [{ title: form.target, rating: Number(form.rating) || undefined }] : [], status: 'submitted' }, 'Review submitted for employee acknowledgement')}>Submit review</Button></Card><Card title="Reviews"><DataTable rows={reviewQ.data ?? []} loading={reviewQ.isLoading} empty="No reviews" columns={[{ key: 'employee', header: 'Employee', render: (r: any) => (employees.data?.data ?? []).find((e: any) => e._id === r.employeeId)?.name ?? String(r.employeeId) }, { key: 'period', header: 'Period', render: (r: any) => `${date(r.periodStart)} – ${date(r.periodEnd)}` }, { key: 'feedback', header: 'Feedback', render: (r: any) => r.feedback ?? '—' }, { key: 'status', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> }]} /></Card></div>}
    {feature === 'assets' && <div className="space-y-4"><Card title="Assign company property"><div className="grid gap-3 sm:grid-cols-2"><Field label="Employee"><Select value={form.employeeId ?? ''} onChange={(e) => setForm({ ...form, employeeId: e.target.value })} options={(employees.data?.data ?? []).map((e: any) => ({ value: e._id, label: `${e.name} · ${e.employeeNo}` }))} placeholder="Choose employee" /></Field><Field label="Asset name"><Input value={form.name ?? ''} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field><Field label="Category"><Input value={form.category ?? ''} onChange={(e) => setForm({ ...form, category: e.target.value })} placeholder="Phone, laptop, uniform…" /></Field><Field label="Serial number"><Input value={form.serialNumber ?? ''} onChange={(e) => setForm({ ...form, serialNumber: e.target.value })} /></Field><Field label="Condition"><Select value={form.condition ?? 'good'} onChange={(e) => setForm({ ...form, condition: e.target.value })} options={['new', 'good', 'fair', 'damaged', 'lost'].map((x) => ({ value: x, label: x }))} /></Field></div><Button className="mt-3" disabled={!form.employeeId || !form.name || !form.category} onClick={() => void run('/hr/assets', { ...form, serialNumber: form.serialNumber || undefined }, 'Asset assigned')}>Assign asset</Button></Card><Card title="Asset register"><DataTable rows={assetQ.data ?? []} loading={assetQ.isLoading} empty="No assets assigned" columns={[{ key: 'employee', header: 'Employee', render: (r: any) => r.employee?.name ?? '—' }, { key: 'name', header: 'Asset', render: (r: any) => r.name }, { key: 'serial', header: 'Serial', render: (r: any) => r.serialNumber ?? '—' }, { key: 'condition', header: 'Condition', render: (r: any) => r.condition }, { key: 'return', header: '', render: (r: any) => !r.returnedAt && <Button size="sm" variant="secondary" onClick={() => void run(`/hr/assets/${r._id}`, { returnedAt: new Date().toISOString() }, 'Asset return recorded', 'PATCH')}>Record return</Button> }]} /></Card></div>}
    {feature === 'training' && <div className="space-y-4"><Card title="Create a training course"><div className="grid gap-3 sm:grid-cols-2"><Field label="Course title"><Input value={form.title ?? ''} onChange={(e) => setForm({ ...form, title: e.target.value })} /></Field><Field label="Provider"><Input value={form.provider ?? ''} onChange={(e) => setForm({ ...form, provider: e.target.value })} /></Field><Field label="Description"><Input value={form.description ?? ''} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Field></div><Button className="mt-3" disabled={!form.title} onClick={() => void run('/hr/training/courses', { ...form, provider: form.provider || undefined, description: form.description || undefined }, 'Training course created')}>Create course</Button></Card><Card title="Assign a course"><div className="grid gap-3 sm:grid-cols-2"><Field label="Employee"><Select value={form.employeeId ?? ''} onChange={(e) => setForm({ ...form, employeeId: e.target.value })} options={(employees.data?.data ?? []).map((e: any) => ({ value: e._id, label: `${e.name} · ${e.employeeNo}` }))} placeholder="Choose employee" /></Field><Field label="Course"><Select value={form.courseId ?? ''} onChange={(e) => setForm({ ...form, courseId: e.target.value })} options={(trainingQ.data?.courses ?? []).map((c: any) => ({ value: c._id, label: c.title }))} placeholder="Choose course" /></Field></div><Button className="mt-3" disabled={!form.employeeId || !form.courseId} onClick={() => void run('/hr/training/assign', { employeeId: form.employeeId, courseId: form.courseId }, 'Course assigned')}>Assign</Button></Card><Card title="Assignments"><DataTable rows={trainingQ.data?.assignments ?? []} loading={trainingQ.isLoading} empty="No training assignments" columns={[{ key: 'employee', header: 'Employee', render: (r: any) => r.employee?.name ?? '—' }, { key: 'course', header: 'Course', render: (r: any) => trainingQ.data?.courses?.find((c: any) => c._id === r.courseId)?.title ?? '—' }, { key: 'status', header: 'Progress', render: (r: any) => <Select value={r.status} onChange={(e) => void run(`/hr/training/assignments/${r._id}`, { status: e.target.value }, 'Training progress saved', 'PATCH')} options={['assigned', 'in_progress', 'completed', 'waived'].map((s) => ({ value: s, label: s.replace('_', ' ') }))} /> }]} /></Card></div>}
    {feature === 'settings' && <div className="space-y-4">
      <Card title="Optional HR modules"><DataTable rows={modulesQ.data ?? []} loading={modulesQ.isLoading} columns={[{ key: 'name', header: 'Module', render: (r: any) => r.key.replace('_', ' ') }, { key: 'enabled', header: 'Enabled', render: (r: any) => <Checkbox label={r.enabled ? 'On' : 'Off'} checked={r.enabled} onChange={(v) => void run(`/hr/modules/${r.key}`, { enabled: v }, `${r.key} ${v ? 'enabled' : 'disabled'}`, 'PATCH')} /> }]} /></Card>
      {can('payroll.manage') && <Card title="Effective-dated Kenya statutory rules"><p className="mb-3 text-sm text-ink-500">Draft a rules snapshot with the effective month and source. Activation needs payroll approval by a different person. Approved payroll runs keep their own rules snapshot.</p><div className="grid gap-3 sm:grid-cols-2"><Field label="Effective from"><Input type="month" value={ruleFrom} onChange={(e) => setRuleFrom(e.target.value)} /></Field><Field label="Effective to (optional)"><Input type="month" value={ruleTo} onChange={(e) => setRuleTo(e.target.value)} /></Field><Field label="Source / legal reference"><Input value={sourceNote} onChange={(e) => setSourceNote(e.target.value)} placeholder="Official notice, regulation or date checked" /></Field></div><Field className="mt-3" label="Rules JSON"><textarea className="input min-h-64 font-mono text-xs" value={rulesText || (rulesQ.data?.current ? JSON.stringify(rulesQ.data.current, null, 2) : '')} onChange={(e) => setRulesText(e.target.value)} /></Field><Button className="mt-3" disabled={!sourceNote.trim() || !ruleFrom} onClick={async () => { try { const rules = JSON.parse(rulesText || JSON.stringify(rulesQ.data.current)); await api('/hr/payroll/rules', { body: { effectiveFrom: ruleFrom, effectiveTo: ruleTo || undefined, sourceNote, rules } }); setSourceNote(''); setRulesText(''); await qc.invalidateQueries({ queryKey: ['hr-payroll-rules'] }); toast.success('Rules saved as draft'); } catch (err) { setError(err); } }}>Save draft rules</Button><ErrorBox error={error} /><div className="mt-4"><DataTable rows={rulesQ.data?.data ?? []} loading={rulesQ.isLoading} empty="No custom rule sets" columns={[{ key: 'name', header: 'Rule set', render: (r: any) => r.name }, { key: 'effective', header: 'Effective', render: (r: any) => `${r.effectiveFrom} – ${r.effectiveTo ?? 'ongoing'}` }, { key: 'status', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> }, { key: 'activate', header: '', render: (r: any) => r.status === 'draft' && can('payroll.approve') && <Button size="sm" onClick={() => void run(`/hr/payroll/rules/${r._id}/activate`, {}, 'Statutory rule set activated')}>Activate</Button> }]} /></div></Card>}
    </div>}
  </div>;
}

export function BiometricDevicesPage() {
  const toast = useToast(); const qc = useQueryClient(); const locs = useLocations();
  const q = useQuery({ queryKey: ['biometric-devices'], queryFn: () => api<{ data: any[] }>('/biometrics/devices').then((r) => r.data) });
  const [form, setForm] = useState<any>({ name: '', vendor: 'zkteco', model: '', branchId: '', serialNumber: '', ipAddress: '', port: '' });
  const [deviceKey, setDeviceKey] = useState(''); const [deviceId, setDeviceId] = useState(''); const [busy, setBusy] = useState(false);
  const register = async () => {
    setBusy(true);
    try { const r = await api<{ data: any }>('/biometrics/devices', { body: { ...form, branchId: form.branchId || undefined, model: form.model || undefined, serialNumber: form.serialNumber || undefined, ipAddress: form.ipAddress || undefined, port: form.port ? Number(form.port) : undefined } }); setDeviceKey(r.data.deviceKey); toast.success('Device bridge registered. Save the key now; it is shown only once.'); setForm({ name: '', vendor: 'zkteco', model: '', branchId: '', serialNumber: '', ipAddress: '', port: '' }); void qc.invalidateQueries({ queryKey: ['biometric-devices'] }); }
    catch (e) { toast.error(e); } finally { setBusy(false); }
  };
  const importCsv = async (file?: File) => {
    if (!file || !deviceId) { toast.error('Choose a registered device first'); return; }
    setBusy(true);
    try {
      const lines = (await file.text()).trim().split(/\r?\n/);
      const headers = lines.shift()!.split(',').map((x) => x.trim().toLowerCase());
      const col = (name: string) => headers.indexOf(name);
      for (const required of ['event_id', 'employee_no', 'kind', 'at']) if (col(required) < 0) throw new Error(`CSV is missing the ${required} column`);
      const events = lines.filter(Boolean).map((line) => {
        const cells = line.split(',').map((x) => x.trim());
        return { externalId: cells[col('event_id')], employeeNo: cells[col('employee_no')], kind: cells[col('kind')], at: cells[col('at')], method: col('method') >= 0 ? cells[col('method')] : undefined };
      });
      const r = await api<{ data: any }>('/hr/attendance/terminal-events/import', { body: { deviceId, events } });
      toast.success(`Imported ${r.data.imported}; ${r.data.duplicates} duplicates skipped; ${r.data.unmatched} need employee matching.`);
    } catch (e) { toast.error(e); } finally { setBusy(false); }
  };
  return <div><PageHeader title="Biometric devices" subtitle="Register device bridges and import offline punch exports. Vendor IP details are kept for your inventory; the device bridge still performs protocol communication." />
    <div className="mb-4 rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">Direct ZKTeco K40 and Hikvision DS-K1A802MF-B polling is not assumed. This page supports the existing AfeyPOS bridge and an idempotent CSV import for vendor exports. Fingerprint templates stay encrypted and should remain on-device where your vendor bridge supports matching locally.</div>
    <Card title="Register a device"><div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3"><Field label="Device name"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field><Field label="Vendor"><Select value={form.vendor} onChange={(e) => setForm({ ...form, vendor: e.target.value })} options={[{ value: 'zkteco', label: 'ZKTeco' }, { value: 'hikvision', label: 'Hikvision' }, { value: 'secugen', label: 'SecuGen reader bridge' }, { value: 'other', label: 'Other / CSV import' }, { value: 'simulator', label: 'Simulator' }]} /></Field><Field label="Model"><Input value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} /></Field><Field label="Serial number"><Input value={form.serialNumber} onChange={(e) => setForm({ ...form, serialNumber: e.target.value })} /></Field><Field label="IP address (optional)"><Input value={form.ipAddress} onChange={(e) => setForm({ ...form, ipAddress: e.target.value })} /></Field><Field label="Port"><Input type="number" value={form.port} onChange={(e) => setForm({ ...form, port: e.target.value })} /></Field><Field label="Branch"><Select value={form.branchId} onChange={(e) => setForm({ ...form, branchId: e.target.value })} options={(locs.data?.branches ?? []).map((b: any) => ({ value: b._id, label: b.name }))} placeholder="All branches" /></Field></div><Button className="mt-3" loading={busy} disabled={form.name.trim().length < 2} onClick={() => void register()}>Register bridge</Button></Card>
    {deviceKey && <Card title="Bridge key — save this once"><p className="mb-2 text-sm">Configure the local AfeyPOS bridge with this device ID and key. AfeyPOS will not show the key again.</p><code className="block break-all rounded bg-ink-50 p-3 dark:bg-ink-900">{deviceKey}</code><Button className="mt-2" variant="secondary" onClick={() => { void navigator.clipboard?.writeText(deviceKey); toast.success('Copied'); }}>Copy key</Button></Card>}
    <Card title="Offline attendance import"><p className="mb-3 text-sm text-ink-500">Use CSV headers <code>event_id,employee_no,kind,at,method</code>. Each vendor event ID is stored once; unmatched employees stay in the raw event queue for reconciliation.</p><div className="mb-3 flex flex-wrap gap-2"><Select className="max-w-sm" value={deviceId} onChange={(e) => setDeviceId(e.target.value)} options={(q.data ?? []).map((d: any) => ({ value: d._id, label: `${d.name} · ${d.vendor}` }))} placeholder="Choose registered device" /><Input type="file" accept=".csv,text/csv" disabled={!deviceId || busy} onChange={(e) => void importCsv(e.target.files?.[0])} /></div><Button variant="secondary" loading={busy} disabled={!deviceId} onClick={() => api('/hr/attendance/terminal-events/reconcile', { body: {} }).then((r: any) => toast.success(`${r.data.matched} pending events matched`)).catch(toast.error)}>Reconcile unmatched events</Button></Card>
    <Card title="Registered devices"><DataTable rows={q.data ?? []} loading={q.isLoading} empty="No attendance devices registered" columns={[{ key: 'name', header: 'Device', render: (d: any) => <div>{d.name}<div className="text-xs text-ink-500">{d.vendor} {d.model ?? ''} · {d.serialNumber ?? 'No serial'}</div></div> }, { key: 'branch', header: 'Branch', render: (d: any) => locs.data?.branches.find((b: any) => b._id === d.branchId)?.name ?? 'All branches' }, { key: 'address', header: 'Address', render: (d: any) => d.ipAddress ? `${d.ipAddress}${d.port ? `:${d.port}` : ''}` : 'Bridge / USB' }, { key: 'sync', header: 'Last event sync', render: (d: any) => d.lastSyncAt ? date(d.lastSyncAt) : 'Never' }, { key: 'seen', header: 'Bridge seen', render: (d: any) => d.lastSeenAt ? date(d.lastSeenAt) : 'Not connected yet' }]} /></Card>
  </div>;
}

export function HRReportsPage() {
  const [period, setPeriod] = useState(thisMonth()); const { can } = useAuth();
  const q = useQuery({ queryKey: ['hr-analytics', period], queryFn: () => api<{ data: any }>('/hr/analytics', { query: { period } }).then((r) => r.data) });
  const d = q.data;
  return <div><PageHeader title="HR reports" subtitle="Monthly workforce, attendance, leave, recruitment and payroll summary." actions={<Button variant="secondary" onClick={() => void download('/hr/analytics', `hr-summary-${period}.csv`, { period, format: 'csv' })}><Icon name="download" className="h-4 w-4" />CSV</Button>} />
    <Field className="mb-4 max-w-xs" label="Period"><Input type="month" value={period} onChange={(e) => setPeriod(e.target.value)} /></Field>
    {!d ? <Loading /> : <><div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4"><Stat label="Active workforce" value={String(d.workforce)} /><Stat label="Turnover this period" value={String(d.turnover)} /><Stat label="Attendance hours" value={String(d.attendance.hoursWorked)} /><Stat label="Leave days used" value={String(d.leaveDaysTaken)} /><Stat label="Applicants in pipeline" value={String(d.openApplicants)} /><Stat label="Hires" value={String(d.hires)} /><Stat label="Contracts ending soon" value={String(d.contractReminders.length)} hint="Next 45 days" /><Stat label="Assets needing follow-up" value={String(d.assetsNeedingFollowUp)} /></div>
      {can('payroll.manage') && <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4"><Stat label="Gross payroll" value={money(d.payroll?.grossCents)} /><Stat label="Net payroll" value={money(d.payroll?.netCents)} /><Stat label="Employer cost" value={money(d.payroll?.employerCostCents)} /><Stat label="Payroll runs" value={String(d.payrollRuns)} /></div>}
      <div className="grid gap-4 lg:grid-cols-2"><Card title="Headcount by department"><DataTable rows={d.byDepartment} empty="No employee departments assigned" columns={[{ key: 'department', header: 'Department', render: (r: any) => r.department }, { key: 'count', header: 'Employees', className: 'num', render: (r: any) => r.headcount }]} /></Card><Card title="Contract expiry reminders"><DataTable rows={d.contractReminders} empty="No contracts expire in the next 45 days" columns={[{ key: 'employee', header: 'Employee', render: (r: any) => `${r.name} · ${r.employeeNo}` }, { key: 'dept', header: 'Department', render: (r: any) => r.department ?? '—' }, { key: 'end', header: 'Contract end', render: (r: any) => date(r.contractEndDate) }]} /></Card></div>
    </>}</div>;
}
