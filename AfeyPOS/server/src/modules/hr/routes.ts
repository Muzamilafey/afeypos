/**
 * HR: employees, leave, salary advances, attendance and payroll (see payroll.ts and statutory.ts).
 * Runs on head office or a standalone shop; branch servers see HR as managed at HQ.
 */
import { Router } from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { formatMoney } from '@afeypos/shared';
import { env } from '../../config/env.js';
import { Employee, EmployeeHistory, EmployeeSchedule, LeaveRequest, PayrollRun, Payout, SalaryAdvance, ShiftTemplate, Tenant, User } from '../../models/index.js';
import { idParam, objectId, pagination, parse, positiveCents, escapeRegex } from '../../http/validate.js';
import { canSelfApprove, requirePermission } from '../../http/auth.js';
import { AppError, badRequest, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { audit } from '../../lib/audit.js';
import { nextNumber } from '../../lib/numbering.js';
import { toCsv } from '../../lib/csv.js';
import { runAsPlatform } from '../../lib/context.js';
import { normalizePhone } from '../../lib/phone.js';
import { withTransaction } from '../../db/connection.js';
import { nextEmployeeNo } from '../staff/cards.js';
import { createPayouts } from '../payments/payouts.js';
import { attendanceSummary, buildLines, employeesFor, leaveBalance, leaveDays, monthBounds, runTotals, RULES_NAME, userNameMap, type LineInput } from './payroll.js';

const router = Router();

const money = z.number().int().min(0);
const item = z.object({ name: z.string().trim().min(1).max(60), amountCents: money });
const employeeSchema = z.object({
  userId: objectId.nullable().optional(),
  employeeNo: z.string().trim().max(30).optional(),
  name: z.string().trim().min(2).max(120),
  idNumber: z.string().trim().max(20).optional(),
  kraPin: z.string().trim().toUpperCase().regex(/^[AP]\d{9}[A-Z]$/, 'KRA PIN looks like A123456789B').or(z.literal('')).optional(),
  nssfNo: z.string().trim().max(20).optional(),
  shifNo: z.string().trim().max(20).optional(),
  phone: z.string().trim().max(20).optional(),
  email: z.string().trim().email().or(z.literal('')).optional(),
  dateOfBirth: z.coerce.date().optional(),
  gender: z.enum(['female', 'male', 'other']).nullable().optional(),
  address: z.string().trim().max(240).optional(),
  branchId: objectId.nullable().optional(),
  managerId: objectId.nullable().optional(),
  department: z.string().trim().max(60).optional(),
  jobTitle: z.string().trim().max(80).optional(),
  employmentType: z.enum(['permanent', 'contract', 'casual', 'temporary', 'intern']).default('permanent'),
  payType: z.enum(['monthly', 'daily', 'hourly']).default('monthly'),
  rateCents: money,
  allowances: z.array(item.extend({ taxable: z.boolean().default(true) })).max(20).default([]),
  deductions: z.array(item).max(20).default([]),
  pensionCents: money.default(0),
  payMethod: z.enum(['mpesa', 'bank', 'cash']).default('mpesa'),
  mpesaPhone: z.string().trim().max(20).optional(),
  bank: z.object({ name: z.string().max(60).optional(), branch: z.string().max(60).optional(), accountNo: z.string().max(40).optional() }).optional(),
  startDate: z.coerce.date().optional(),
  confirmationDate: z.coerce.date().nullable().optional(),
  contractEndDate: z.coerce.date().nullable().optional(),
  endDate: z.coerce.date().nullable().optional(),
  status: z.enum(['active', 'suspended', 'terminated']).default('active'),
  annualLeaveDays: z.number().min(0).max(60).default(21),
  leaveOpeningDays: z.number().min(-60).max(120).default(0),
  emergencyContact: z.object({ name: z.string().max(80).optional(), relationship: z.string().max(40).optional(), phone: z.string().max(20).optional() }).optional(),
  notes: z.string().max(1000).optional(),
});

const shiftTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const shiftDay = z.object({
  dayOfWeek: z.number().int().min(0).max(6),
  working: z.boolean(),
  startTime: shiftTime.optional(),
  endTime: shiftTime.optional(),
  breakMinutes: z.number().int().min(0).max(600).default(0),
}).superRefine((day, ctx) => {
  if (day.working && (!day.startTime || !day.endTime)) ctx.addIssue({ code: 'custom', message: 'Working days need a start and end time' });
  if (!day.working && (day.startTime || day.endTime || day.breakMinutes)) ctx.addIssue({ code: 'custom', message: 'Rest days cannot include shift times or breaks' });
  if (day.working && day.startTime && day.endTime) {
    const toMinutes = (v: string) => Number(v.slice(0, 2)) * 60 + Number(v.slice(3));
    const start = toMinutes(day.startTime);
    const end = toMinutes(day.endTime);
    const duration = end > start ? end - start : end + 1440 - start;
    if (duration <= 0 || duration > 16 * 60) ctx.addIssue({ code: 'custom', message: 'A shift must be 16 hours or less' });
    if (day.breakMinutes >= duration) ctx.addIssue({ code: 'custom', message: 'Break must be shorter than the shift' });
  }
});
const shiftDays = z.array(shiftDay).length(7).superRefine((days, ctx) => {
  if (new Set(days.map((d) => d.dayOfWeek)).size !== 7) ctx.addIssue({ code: 'custom', message: 'Include each weekday exactly once' });
});
const shiftTemplateInput = z.object({
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(300).optional(),
  branchId: objectId.nullable().optional(),
  department: z.string().trim().max(60).optional(),
  days: shiftDays,
  status: z.enum(['active', 'archived']).optional(),
});

function checkPhones(body: { payMethod?: string; mpesaPhone?: string; phone?: string }) {
  if (body.mpesaPhone && !normalizePhone(body.mpesaPhone)) throw badRequest('Invalid M-Pesa number');
  if (body.payMethod === 'mpesa' && !body.mpesaPhone && !body.phone) throw badRequest('Enter the M-Pesa number salaries are paid to');
}

async function checkManager(managerId: unknown, employeeId?: unknown) {
  if (!managerId) return;
  const seen = new Set<string>();
  let cursor: unknown = managerId;
  for (let depth = 0; cursor && depth < 100; depth += 1) {
    const key = String(cursor);
    if (employeeId && key === String(employeeId)) throw badRequest('This reporting line would create a manager loop');
    if (seen.has(key)) throw badRequest('The selected manager already has an invalid reporting loop');
    seen.add(key);
    const manager = await Employee.findById(cursor, { _id: 1, managerId: 1, status: 1 }).lean();
    if (!manager || manager.status !== 'active') throw badRequest('Choose an active employee as the manager');
    cursor = manager.managerId;
  }
  if (cursor) throw badRequest('The manager reporting chain is too deep');
}

const trackedEmployeeFields = [
  ['branchId', 'organization'], ['department', 'organization'], ['jobTitle', 'organization'], ['managerId', 'organization'],
  ['employmentType', 'employment'], ['payType', 'pay'], ['rateCents', 'pay'], ['payMethod', 'pay'],
  ['startDate', 'employment'], ['confirmationDate', 'employment'], ['contractEndDate', 'employment'], ['endDate', 'employment'], ['status', 'status'],
] as const;

function historyValue(value: unknown) {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object' && '_bsontype' in value) return String(value);
  return value;
}

function eatDateKey(value: Date) {
  return new Date(value.getTime() + 3 * 3600_000).toISOString().slice(0, 10);
}

// ---------- employees ----------
router.get('/hr/employees', requirePermission('hr.manage'), async (req, res) => {
  const q = parse(pagination.extend({ status: z.string().optional(), branchId: objectId.optional() }), req.query);
  const filter: Record<string, unknown> = {};
  if (q.status) filter.status = q.status;
  if (q.branchId) filter.branchId = q.branchId;
  if (q.q) filter.$or = [{ name: new RegExp(escapeRegex(q.q), 'i') }, { employeeNo: new RegExp(escapeRegex(q.q), 'i') }, { idNumber: q.q }, { phone: q.q }];
  const [data, total] = await Promise.all([Employee.find(filter).sort({ employeeNo: 1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(), Employee.countDocuments(filter)]);
  res.json({ data, total, page: q.page, limit: q.limit });
});

router.get('/hr/employees/:id', requirePermission('hr.manage'), async (req, res) => {
  const e = await Employee.findById(idParam(req.params.id)).lean();
  if (!e) throw notFound('Employee');
  const now = new Date();
  const period = new Date(now.getTime() + 3 * 3600_000).toISOString().slice(0, 7);
  const { start, end } = monthBounds(period);
  const att = e.userId ? (await attendanceSummary([e.userId], start, end)).get(String(e.userId)) : undefined;
  const [leave, advances, leaveRequests, history, manager] = await Promise.all([
    leaveBalance(e),
    SalaryAdvance.find({ employeeId: e._id }).sort({ createdAt: -1 }).limit(20).lean(),
    LeaveRequest.find({ employeeId: e._id }).sort({ from: -1 }).limit(20).lean(),
    EmployeeHistory.find({ employeeId: e._id }).sort({ effectiveAt: -1, createdAt: -1 }).limit(100).lean(),
    e.managerId ? Employee.findById(e.managerId, { name: 1, employeeNo: 1 }).lean() : Promise.resolve(null),
  ]);
  const payslips = await PayrollRun.aggregate([{ $match: { status: { $in: ['approved', 'paid'] }, 'lines.employeeId': e._id } }, { $sort: { period: -1 } }, { $limit: 12 }, { $project: { number: 1, period: 1, status: 1, line: { $first: { $filter: { input: '$lines', cond: { $eq: ['$$this.employeeId', e._id] } } } } } }]);
  res.json({ data: { ...e, manager, leave, advances, leaveRequests, history, attendance: { period, hours: att?.hours ?? 0, days: att?.days ?? 0, clockedIn: att?.open ?? false }, payslips: payslips.map((p) => ({ runId: p._id, number: p.number, period: p.period, status: p.status, lineId: p.line?._id, grossCents: p.line?.grossCents, netCents: p.line?.netCents })) } });
});

router.post('/hr/employees', requirePermission('hr.manage'), async (req, res) => {
  const body = parse(employeeSchema, req.body);
  checkPhones(body);
  if (req.auth!.branchIds.length && (!body.branchId || !req.auth!.branchIds.some((id) => String(id) === String(body.branchId)))) throw forbidden('Choose one of your assigned branches');
  await checkManager(body.managerId);
  let employeeNo = body.employeeNo;
  if (body.userId) {
    const u = await User.findById(body.userId);
    if (!u) throw notFound('User');
    if (!u.employeeNo) {
      u.employeeNo = employeeNo || (await nextEmployeeNo());
      await u.save();
    }
    employeeNo = u.employeeNo;
  }
  const e = await Employee.create({ ...body, kraPin: body.kraPin || undefined, email: body.email || undefined, employeeNo: employeeNo || (await nextEmployeeNo()) }).catch((err) => {
    if (err?.code === 11000) throw unprocessable(err.keyPattern?.userId ? 'That user already has an employee record' : 'That employee number is already used', 'DUPLICATE');
    throw err;
  });
  await audit(req, { action: 'hr.employee_created', entity: 'Employee', entityId: e._id, details: { employeeNo: e.employeeNo } });
  res.status(201).json({ data: e });
});

router.patch('/hr/employees/:id', requirePermission('hr.manage'), async (req, res) => {
  const body = parse(employeeSchema.partial().extend({ effectiveAt: z.coerce.date().optional() }), req.body);
  const e = await Employee.findById(idParam(req.params.id));
  if (!e) throw notFound('Employee');
  checkPhones({ ...e.toObject(), ...body } as any);
  if (body.branchId !== undefined && req.auth!.branchIds.length && (!body.branchId || !req.auth!.branchIds.some((id) => String(id) === String(body.branchId)))) throw forbidden('You cannot move an employee outside your assigned branches');
  if (body.managerId !== undefined) await checkManager(body.managerId, e._id);
  const effectiveAt = body.effectiveAt ?? new Date();
  const today = eatDateKey(new Date());
  if (eatDateKey(effectiveAt) > today) throw badRequest('Employee changes must take effect today or earlier');
  const before = e.toObject();
  const { effectiveAt: _effectiveAt, ...updates } = body;
  Object.assign(e, { ...updates, ...(body.kraPin === '' ? { kraPin: undefined } : {}), ...(body.email === '' ? { email: undefined } : {}) });
  if (body.status === 'terminated' && !e.endDate) e.endDate = new Date();
  const changes = trackedEmployeeFields.flatMap(([field, category]) => {
    const oldValue = historyValue((before as any)[field]);
    const newValue = historyValue((e as any)[field]);
    return JSON.stringify(oldValue) === JSON.stringify(newValue) ? [] : [{ field, category, before: oldValue, after: newValue }];
  });
  await withTransaction(async () => {
    await e.save();
    if (changes.length) {
      const categories = [...new Set(changes.map((change) => change.category))];
      for (const category of categories) {
        const categoryChanges = changes.filter((change) => change.category === category);
        await EmployeeHistory.create({
          employeeId: e._id,
          effectiveAt,
          changedBy: req.auth!.userId,
          category,
          changes: categoryChanges.map(({ field, before: from, after }) => ({ field, before: from, after })),
          fromBranchId: before.branchId,
          toBranchId: e.branchId,
        });
      }
    }
  });
  await audit(req, { action: 'hr.employee_updated', entity: 'Employee', entityId: e._id, details: { fields: Object.keys(updates), effectiveAt: effectiveAt.toISOString(), historyEntries: new Set(changes.map((change) => change.category)).size } });
  res.json({ data: e });
});

// ---------- weekly shift patterns and effective-dated assignments ----------
router.get('/hr/shifts/templates', requirePermission('hr.manage'), async (req, res) => {
  const q = parse(z.object({ status: z.enum(['active', 'archived', 'all']).default('active'), branchId: objectId.optional() }), req.query);
  const filter: Record<string, unknown> = {};
  if (q.status !== 'all') filter.status = q.status;
  if (q.branchId) filter.branchId = q.branchId;
  res.json({ data: await ShiftTemplate.find(filter).sort({ name: 1 }).lean() });
});

router.post('/hr/shifts/templates', requirePermission('hr.manage'), async (req, res) => {
  const body = parse(shiftTemplateInput, req.body);
  let branchId = body.branchId;
  if (req.auth!.branchIds.length) {
    branchId ??= req.auth!.branchIds.length === 1 ? req.auth!.branchIds[0] : undefined;
    if (!branchId || !req.auth!.branchIds.some((id) => String(id) === String(branchId))) throw forbidden('Choose one of your assigned branches');
  }
  const template = await ShiftTemplate.create({ ...body, branchId, createdBy: req.auth!.userId, updatedBy: req.auth!.userId });
  await audit(req, { action: 'hr.shift_template_created', entity: 'ShiftTemplate', entityId: template._id, details: { name: template.name } });
  res.status(201).json({ data: template });
});

router.patch('/hr/shifts/templates/:id', requirePermission('hr.manage'), async (req, res) => {
  const body = parse(shiftTemplateInput.partial(), req.body);
  const template = await ShiftTemplate.findById(idParam(req.params.id));
  if (!template) throw notFound('Shift template');
  if (body.branchId !== undefined && req.auth!.branchIds.length && (!body.branchId || !req.auth!.branchIds.some((id) => String(id) === String(body.branchId)))) throw forbidden('You cannot move a shift pattern outside your assigned branches');
  Object.assign(template, body, { updatedBy: req.auth!.userId });
  await template.save();
  await audit(req, { action: 'hr.shift_template_updated', entity: 'ShiftTemplate', entityId: template._id, details: { fields: Object.keys(body) } });
  res.json({ data: template });
});

router.get('/hr/shifts/assignments', requirePermission('hr.manage'), async (req, res) => {
  const q = parse(z.object({ employeeId: objectId.optional(), activeOn: z.coerce.date().optional() }), req.query);
  const filter: Record<string, unknown> = {};
  if (q.employeeId) filter.employeeId = q.employeeId;
  if (q.activeOn) filter.$and = [{ effectiveFrom: { $lte: q.activeOn } }, { $or: [{ effectiveTo: null }, { effectiveTo: { $gte: q.activeOn } }] }];
  const data = await EmployeeSchedule.find(filter).sort({ effectiveFrom: -1 }).limit(500).lean();
  const employeeIds = [...new Set(data.map((x) => String(x.employeeId)))];
  const templateIds = [...new Set(data.map((x) => String(x.templateId)))];
  const [employees, templates] = await Promise.all([
    Employee.find({ _id: { $in: employeeIds } }, { name: 1, employeeNo: 1 }).lean(),
    ShiftTemplate.find({ _id: { $in: templateIds } }, { name: 1, days: 1 }).lean(),
  ]);
  const employeeMap = new Map(employees.map((x) => [String(x._id), x]));
  const templateMap = new Map(templates.map((x) => [String(x._id), x]));
  res.json({ data: data.map((x) => ({ ...x, employee: employeeMap.get(String(x.employeeId)), template: x.templateSnapshot ?? templateMap.get(String(x.templateId)) })) });
});

router.post('/hr/shifts/assignments', requirePermission('hr.manage'), async (req, res) => {
  const body = parse(z.object({ employeeId: objectId, templateId: objectId, effectiveFrom: z.coerce.date(), effectiveTo: z.coerce.date().nullable().optional(), notes: z.string().trim().max(300).optional() }), req.body);
  if (body.effectiveTo && body.effectiveTo < body.effectiveFrom) throw badRequest('The schedule ends before it starts');
  const [employee, template] = await Promise.all([Employee.findById(body.employeeId).lean(), ShiftTemplate.findById(body.templateId).lean()]);
  if (!employee) throw notFound('Employee');
  if (!template || template.status !== 'active') throw notFound('Active shift template');
  if (template.branchId && String(template.branchId) !== String(employee.branchId ?? '')) throw badRequest('The shift template belongs to a different branch');
  const overlap = await EmployeeSchedule.findOne({
    employeeId: employee._id,
    effectiveFrom: { $lte: body.effectiveTo ?? new Date('9999-12-31T00:00:00.000Z') },
    $or: [{ effectiveTo: null }, { effectiveTo: { $gte: body.effectiveFrom } }],
  }).lean();
  if (overlap) throw unprocessable('This employee already has a schedule during those dates. End the current assignment before adding another.', 'SCHEDULE_OVERLAP');
  const assignment = await EmployeeSchedule.create({
    ...body,
    branchId: employee.branchId,
    templateSnapshot: { name: template.name, department: template.department, days: template.days },
    assignedBy: req.auth!.userId,
  });
  await audit(req, { action: 'hr.shift_assigned', entity: 'EmployeeSchedule', entityId: assignment._id, details: { employeeId: employee._id, templateId: template._id, effectiveFrom: body.effectiveFrom.toISOString() } });
  res.status(201).json({ data: assignment });
});

router.patch('/hr/shifts/assignments/:id', requirePermission('hr.manage'), async (req, res) => {
  const body = parse(z.object({ effectiveTo: z.coerce.date().nullable(), notes: z.string().trim().max(300).optional() }), req.body);
  const assignment = await EmployeeSchedule.findById(idParam(req.params.id));
  if (!assignment) throw notFound('Schedule assignment');
  if (body.effectiveTo && body.effectiveTo < assignment.effectiveFrom) throw badRequest('The schedule ends before it starts');
  const proposedEnd = body.effectiveTo ?? new Date('9999-12-31T00:00:00.000Z');
  const overlap = await EmployeeSchedule.findOne({ _id: { $ne: assignment._id }, employeeId: assignment.employeeId, effectiveFrom: { $lte: proposedEnd }, $or: [{ effectiveTo: null }, { effectiveTo: { $gte: assignment.effectiveFrom } }] }).lean();
  if (overlap) throw unprocessable('The updated schedule dates overlap another assignment', 'SCHEDULE_OVERLAP');
  Object.assign(assignment, body);
  await assignment.save();
  await audit(req, { action: 'hr.shift_assignment_updated', entity: 'EmployeeSchedule', entityId: assignment._id, details: { fields: Object.keys(body) } });
  res.json({ data: assignment });
});

/** Adds an employee record for every active staff login that has none yet (salary to be filled in). */
router.post('/hr/employees/import-users', requirePermission('hr.manage'), async (req, res) => {
  const linked = new Set((await Employee.find({ userId: { $ne: null } }, { userId: 1 }).lean()).map((e) => String(e.userId)));
  const users = (await User.find({ status: 'active' }).lean()).filter((u) => !linked.has(String(u._id)));
  const created = [];
  for (const u of users) {
    let no = u.employeeNo;
    if (!no) {
      no = await nextEmployeeNo();
      await User.updateOne({ _id: u._id }, { $set: { employeeNo: no } });
    }
    created.push(await Employee.create({ userId: u._id, employeeNo: no, name: u.name, phone: u.phone, email: u.email, mpesaPhone: u.phone, jobTitle: u.jobTitle, branchId: u.branchIds?.[0], rateCents: 0, payMethod: u.phone ? 'mpesa' : 'cash' }));
  }
  await audit(req, { action: 'hr.employees_imported', details: { count: created.length } });
  res.status(201).json({ data: created, count: created.length });
});

// ---------- attendance ----------
router.get('/hr/attendance/launcher.cmd', requirePermission('hr.manage'), async (_req, res) => {
  if (env().DEPLOYMENT_MODE === 'hq') throw new AppError(409, 'LOCAL_LAUNCHER_ONLY', 'Download the attendance launcher from the local Afey POS installation on the attendance computer.');
  const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
  const cmdRoot = appRoot.replace(/%/g, '%%');
  const cmd = [
    '@echo off',
    'setlocal',
    `set "AFEYPOS_ROOT=${cmdRoot}"`,
    'if not exist "%AFEYPOS_ROOT%\\scripts\\attendance-launch.mjs" (echo This command file must be run on the Afey POS computer. & pause & exit /b 1)',
    'fltmc >nul 2>&1',
    'if errorlevel 1 (',
    '  set "AFEYPOS_CMD=%~f0"',
    '  echo Requesting administrator access to install the attendance startup task...',
    '  powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath $env:AFEYPOS_CMD -Verb RunAs"',
    '  exit /b',
    ')',
    'node "%AFEYPOS_ROOT%\\scripts\\attendance-launch.mjs"',
    'if errorlevel 1 pause',
  ].join('\r\n') + '\r\n';
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', 'attachment; filename="AfeyPOS-Attendance.cmd"');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.send(cmd);
});

router.get('/hr/attendance', requirePermission('hr.manage'), async (req, res) => {
  const q = parse(z.object({ period: z.string().regex(/^\d{4}-\d{2}$/).optional(), format: z.enum(['json', 'csv']).default('json') }), req.query);
  const period = q.period ?? new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 7);
  const { start, end } = monthBounds(period);
  // Keep the calendar-day rate for compatibility and compare scheduled dates separately.
  const [year, month] = period.split('-').map(Number);
  const periodStartDay = Date.UTC(year!, month! - 1, 1);
  const periodEndDay = Date.UTC(year!, month!, 1);
  const todayEat = new Date(Date.now() + 3 * 3600_000);
  const todayEatStart = Date.UTC(todayEat.getUTCFullYear(), todayEat.getUTCMonth(), todayEat.getUTCDate());
  const rateEndDay = Math.min(periodEndDay, todayEatStart + 24 * 3600_000);
  const daysElapsed = Math.max(0, Math.floor((rateEndDay - periodStartDay) / (24 * 3600_000)));
  const employees = await Employee.find({ userId: { $ne: null } }).lean();
  const [att, assignments] = await Promise.all([
    attendanceSummary(employees.map((e) => e.userId!), start, end),
    EmployeeSchedule.find({ employeeId: { $in: employees.map((e) => e._id) }, effectiveFrom: { $lt: end }, $or: [{ effectiveTo: null }, { effectiveTo: { $gte: start } }] }).lean(),
  ]);
  const schedulesByEmployee = new Map<string, typeof assignments>();
  for (const assignment of assignments) {
    const list = schedulesByEmployee.get(String(assignment.employeeId)) ?? [];
    list.push(assignment);
    schedulesByEmployee.set(String(assignment.employeeId), list);
  }
  const rows = employees.map((e) => {
    const a = att.get(String(e.userId));
    const attendanceCount = a?.attendanceCount ?? 0;
    const employeeSchedules = schedulesByEmployee.get(String(e._id)) ?? [];
    const expectedDates = new Set<string>();
    for (let offset = 0; offset < daysElapsed; offset += 1) {
      const day = new Date(periodStartDay + offset * 24 * 3600_000);
      const dayKey = day.toISOString().slice(0, 10);
      const assignment = employeeSchedules.find((x) => {
        const from = new Date(x.effectiveFrom).toISOString().slice(0, 10);
        const to = x.effectiveTo ? new Date(x.effectiveTo).toISOString().slice(0, 10) : null;
        return dayKey >= from && (!to || dayKey <= to);
      });
      const shift = assignment?.templateSnapshot?.days?.find((d) => d.dayOfWeek === day.getUTCDay());
      if (shift?.working) expectedDates.add(dayKey);
    }
    const scheduledPresentDays = [...expectedDates].filter((day) => a?.clockInDates.has(day)).length;
    const scheduledDays = expectedDates.size;
    return {
      employeeNo: e.employeeNo,
      name: e.name,
      daysPresent: a?.days ?? 0,
      attendanceCount,
      attendanceRate: daysElapsed ? Math.round((attendanceCount / daysElapsed) * 10_000) / 100 : 0,
      scheduledDays,
      scheduledPresentDays,
      missingPunchDays: Math.max(0, scheduledDays - scheduledPresentDays),
      scheduledAttendanceRate: scheduledDays ? Math.round((scheduledPresentDays / scheduledDays) * 10_000) / 100 : null,
      hoursWorked: a?.hours ?? 0,
      clockedInNow: a?.open ?? false,
    };
  });
  if (q.format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="attendance-${period}.csv"`);
    return res.send(toCsv(rows));
  }
  res.json({ data: rows, period, daysElapsed });
});

// ---------- leave ----------
router.get('/hr/leave', requirePermission('hr.manage'), async (req, res) => {
  const q = parse(z.object({ status: z.string().optional(), employeeId: objectId.optional() }), req.query);
  const filter: Record<string, unknown> = {};
  if (q.status) filter.status = q.status;
  if (q.employeeId) filter.employeeId = q.employeeId;
  const rows = await LeaveRequest.find(filter).sort({ from: -1 }).limit(500).lean();
  const names = new Map((await Employee.find({ _id: { $in: rows.map((r) => r.employeeId) } }, { name: 1, employeeNo: 1 }).lean()).map((e) => [String(e._id), e]));
  res.json({ data: rows.map((r) => ({ ...r, employee: names.get(String(r.employeeId)) })) });
});

router.post('/hr/leave', requirePermission('hr.manage'), async (req, res) => {
  const body = parse(z.object({ employeeId: objectId, type: z.enum(['annual', 'sick', 'maternity', 'paternity', 'compassionate', 'unpaid']), from: z.coerce.date(), to: z.coerce.date(), days: z.number().positive().max(120).optional(), reason: z.string().max(300).optional() }), req.body);
  if (body.to < body.from) throw badRequest('The leave ends before it starts');
  const e = await Employee.findById(body.employeeId).lean();
  if (!e) throw notFound('Employee');
  const days = body.days ?? leaveDays(body.from, body.to);
  if (body.type === 'annual') {
    const bal = await leaveBalance(e, body.from.getUTCFullYear());
    if (days > bal.available - bal.pending) throw unprocessable(`Only ${Math.max(0, bal.available - bal.pending)} annual leave days are available`, 'LEAVE_EXCEEDS_BALANCE');
  }
  const l = await LeaveRequest.create({ ...body, days, requestedBy: req.auth!.userId });
  await audit(req, { action: 'hr.leave_requested', entity: 'LeaveRequest', entityId: l._id, details: { type: body.type, days } });
  res.status(201).json({ data: l });
});

router.post('/hr/leave/:id/decide', requirePermission('hr.manage'), async (req, res) => {
  const body = parse(z.object({ approve: z.boolean(), note: z.string().max(300).optional() }), req.body);
  const l = await LeaveRequest.findOneAndUpdate({ _id: idParam(req.params.id), status: 'pending' }, { $set: { status: body.approve ? 'approved' : 'rejected', decidedBy: req.auth!.userId, decidedAt: new Date(), decisionNote: body.note } }, { new: true });
  if (!l) throw unprocessable('This leave request has already been decided', 'ALREADY_DECIDED');
  await audit(req, { action: body.approve ? 'hr.leave_approved' : 'hr.leave_rejected', entity: 'LeaveRequest', entityId: l._id });
  res.json({ data: l });
});

router.post('/hr/leave/:id/cancel', requirePermission('hr.manage'), async (req, res) => {
  const l = await LeaveRequest.findOneAndUpdate({ _id: idParam(req.params.id), status: { $in: ['pending', 'approved'] } }, { $set: { status: 'cancelled' } }, { new: true });
  if (!l) throw notFound('Leave request');
  res.json({ data: l });
});

// ---------- salary advances ----------
router.get('/hr/advances', requirePermission('hr.manage'), async (req, res) => {
  const q = parse(z.object({ status: z.string().optional(), employeeId: objectId.optional() }), req.query);
  const filter: Record<string, unknown> = {};
  if (q.status) filter.status = q.status;
  if (q.employeeId) filter.employeeId = q.employeeId;
  const rows = await SalaryAdvance.find(filter).sort({ createdAt: -1 }).limit(500).lean();
  const names = new Map((await Employee.find({ _id: { $in: rows.map((r) => r.employeeId) } }, { name: 1, employeeNo: 1 }).lean()).map((e) => [String(e._id), e]));
  res.json({ data: rows.map((r) => ({ ...r, employee: names.get(String(r.employeeId)), outstandingCents: r.amountCents - r.recoveredCents })) });
});

router.post('/hr/advances', requirePermission('hr.manage'), async (req, res) => {
  const body = parse(z.object({ employeeId: objectId, amountCents: positiveCents, installmentCents: positiveCents.optional(), reason: z.string().max(300).optional(), payMethod: z.enum(['mpesa', 'cash', 'bank']).default('cash') }), req.body);
  const e = await Employee.findById(body.employeeId).lean();
  if (!e) throw notFound('Employee');
  const a = await SalaryAdvance.create({ ...body, installmentCents: Math.min(body.installmentCents ?? body.amountCents, body.amountCents), number: await nextNumber('advance', 'ADV'), requestedBy: req.auth!.userId });
  await audit(req, { action: 'hr.advance_requested', entity: 'SalaryAdvance', entityId: a._id, details: { amountCents: a.amountCents } });
  res.status(201).json({ data: a });
});

router.post('/hr/advances/:id/approve', requirePermission('payroll.approve'), async (req, res) => {
  const body = parse(z.object({ approve: z.boolean().default(true) }), req.body ?? {});
  const a = await SalaryAdvance.findById(idParam(req.params.id));
  if (!a || a.status !== 'requested') throw unprocessable('Only requested advances can be decided', 'NOT_REQUESTED');
  const self = String(a.requestedBy) === String(req.auth!.userId);
  if (self && !canSelfApprove(req)) throw forbidden('Another person must approve an advance you requested');
  a.status = body.approve ? 'approved' : 'rejected';
  a.approvedBy = req.auth!.userId;
  await a.save();
  await audit(req, { action: body.approve ? 'hr.advance_approved' : 'hr.advance_rejected', entity: 'SalaryAdvance', entityId: a._id, ...(self ? { details: { selfApproved: true } } : {}) });
  res.json({ data: a });
});

/** Pays out an approved advance: in cash/bank (recorded now) or as an M-Pesa B2C payout that is approved and sent like any payout. */
router.post('/hr/advances/:id/pay', requirePermission('payroll.manage'), async (req, res) => {
  const a = await SalaryAdvance.findById(idParam(req.params.id));
  if (!a || a.status !== 'approved') throw unprocessable('Only approved advances can be paid', 'NOT_APPROVED');
  if (a.payMethod === 'mpesa') {
    if (a.payoutId) throw unprocessable('A payout already exists for this advance', 'ALREADY_PAYING');
    const e = (await Employee.findById(a.employeeId).lean())!;
    const [p] = await createPayouts([{ purpose: 'salary', amountCents: a.amountCents, phone: e.mpesaPhone ?? e.phone ?? '', payeeName: e.name, employeeId: e._id, ref: { type: 'SalaryAdvance', id: a._id, number: a.number } }], req.auth!.userId);
    a.payoutId = p._id;
    await a.save();
    return res.json({ data: a, payout: p });
  }
  a.status = 'paid';
  a.paidAt = new Date();
  await a.save();
  await audit(req, { action: 'hr.advance_paid', entity: 'SalaryAdvance', entityId: a._id, details: { method: a.payMethod } });
  res.json({ data: a });
});

// ---------- payroll ----------
const inputSchema = z.object({
  daysWorked: z.number().min(0).max(31).optional(),
  hoursWorked: z.number().min(0).max(400).optional(),
  overtimeCents: money.optional(),
  bonusCents: money.optional(),
  extraAllowances: z.array(item.extend({ taxable: z.boolean().default(true) })).max(10).optional(),
  extraDeductions: z.array(item).max(10).optional(),
  holdAdvance: z.boolean().optional(),
});

async function loadRun(id: unknown) {
  const run = await PayrollRun.findById(idParam(id));
  if (!run) throw notFound('Payroll run');
  return run;
}

router.get('/hr/payroll', requirePermission('payroll.manage'), async (_req, res) => {
  res.json({ data: await PayrollRun.find({}, { lines: 0 }).sort({ period: -1, createdAt: -1 }).limit(100).lean() });
});

router.get('/hr/payroll/:id', requirePermission('payroll.manage'), async (req, res) => {
  const run = await PayrollRun.findById(idParam(req.params.id)).lean();
  if (!run) throw notFound('Payroll run');
  const names = await userNameMap([run.preparedBy, run.approvedBy]);
  const payouts = await Payout.find({ _id: { $in: run.lines.map((l) => l.payoutId).filter(Boolean) } }, { status: 1, receiptNumber: 1, resultDesc: 1 }).lean();
  res.json({ data: { ...run, preparedByName: names.get(String(run.preparedBy)), approvedByName: run.approvedBy ? names.get(String(run.approvedBy)) : undefined, payouts } });
});

router.post('/hr/payroll', requirePermission('payroll.manage'), async (req, res) => {
  const body = parse(z.object({ period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/), branchId: objectId.optional(), inputs: z.record(z.string(), inputSchema).default({}), notes: z.string().max(300).optional() }), req.body);
  const existing = await PayrollRun.findOne({ period: body.period, branchId: body.branchId ?? null, status: { $ne: 'cancelled' } }).lean();
  if (existing) throw unprocessable(`Payroll ${existing.number} already exists for ${body.period}; cancel it first or edit it`, 'PAYROLL_EXISTS');
  const employees = await employeesFor(body.branchId);
  if (!employees.length) throw unprocessable('No active employees to pay', 'NO_EMPLOYEES');
  const lines = await buildLines(employees, body.period, body.inputs as Record<string, LineInput>);
  const { start, end } = monthBounds(body.period);
  const run = await PayrollRun.create({ number: await nextNumber('payroll', 'PAY'), period: body.period, periodStart: start, periodEnd: new Date(end.getTime() - 1), branchId: body.branchId, lines, totals: runTotals(lines), rules: RULES_NAME, preparedBy: req.auth!.userId, notes: body.notes });
  await audit(req, { action: 'hr.payroll_created', entity: 'PayrollRun', entityId: run._id, details: { period: body.period, employees: lines.length, netCents: run.totals?.netCents } });
  res.status(201).json({ data: run });
});

/** Changes one employee's entries (days, hours, overtime, one-off items) and recalculates that payslip. */
router.patch('/hr/payroll/:id/lines/:lineId', requirePermission('payroll.manage'), async (req, res) => {
  const input = parse(inputSchema, req.body);
  const run = await loadRun(req.params.id);
  if (run.status !== 'draft') throw unprocessable('Only draft payrolls can be changed', 'NOT_DRAFT');
  const line = run.lines.id(String(req.params.lineId));
  if (!line) throw notFound('Payslip');
  const e = await Employee.findById(line.employeeId).lean();
  if (!e) throw notFound('Employee');
  const merged = { ...(line.input ?? {}), ...input };
  const [fresh] = await buildLines([e], run.period, { [String(e._id)]: merged });
  line.set(fresh);
  run.totals = runTotals(run.lines) as any;
  run.markModified('lines');
  await run.save();
  res.json({ data: run });
});

/** Rebuilds a draft from current employee records, keeping what was entered per employee. */
router.post('/hr/payroll/:id/recalculate', requirePermission('payroll.manage'), async (req, res) => {
  const run = await loadRun(req.params.id);
  if (run.status !== 'draft') throw unprocessable('Only draft payrolls can be recalculated', 'NOT_DRAFT');
  const inputs = Object.fromEntries(run.lines.map((l) => [String(l.employeeId), l.input ?? {}]));
  const lines = await buildLines(await employeesFor(run.branchId), run.period, inputs);
  run.set({ lines, totals: runTotals(lines), rules: RULES_NAME });
  await run.save();
  res.json({ data: run });
});

/** A different person approves (owners and administrators may approve their own); advance recoveries are booked here. */
router.post('/hr/payroll/:id/approve', requirePermission('payroll.approve'), async (req, res) => {
  const run = await withTransaction(async () => {
    const r = await loadRun(req.params.id);
    if (r.status !== 'draft') throw unprocessable('Only draft payrolls can be approved', 'NOT_DRAFT');
    if (String(r.preparedBy) === String(req.auth!.userId) && !canSelfApprove(req)) throw forbidden('Another person must approve a payroll you prepared');
    for (const line of r.lines) {
      let left = line.advanceRecoveryCents ?? 0;
      if (!left) continue;
      for (const a of await SalaryAdvance.find({ employeeId: line.employeeId, status: 'paid' }).sort({ createdAt: 1 })) {
        if (left <= 0) break;
        const take = Math.min(left, a.installmentCents, a.amountCents - a.recoveredCents);
        a.recoveredCents += take;
        if (a.recoveredCents >= a.amountCents) a.status = 'settled';
        await a.save();
        left -= take;
      }
    }
    r.status = 'approved';
    r.approvedBy = req.auth!.userId;
    r.approvedAt = new Date();
    await r.save();
    return r;
  });
  await audit(req, { action: 'hr.payroll_approved', entity: 'PayrollRun', entityId: run._id, details: { netCents: run.totals?.netCents } });
  res.json({ data: run });
});

router.post('/hr/payroll/:id/cancel', requirePermission('payroll.approve'), async (req, res) => {
  const run = await withTransaction(async () => {
    const r = await loadRun(req.params.id);
    if (r.status === 'paid' || r.lines.some((l) => l.paid || l.payoutId)) throw unprocessable('Payments have started for this payroll; it cannot be cancelled', 'PAYROLL_PAID');
    if (r.status === 'cancelled') return r;
    if (r.status === 'approved') {
      // Give the recovered advance amounts back.
      for (const line of r.lines) {
        let left = line.advanceRecoveryCents ?? 0;
        for (const a of await SalaryAdvance.find({ employeeId: line.employeeId, recoveredCents: { $gt: 0 } }).sort({ createdAt: -1 })) {
          if (left <= 0) break;
          const back = Math.min(left, a.recoveredCents);
          a.recoveredCents -= back;
          a.status = 'paid';
          await a.save();
          left -= back;
        }
      }
    }
    r.status = 'cancelled';
    await r.save();
    return r;
  });
  await audit(req, { action: 'hr.payroll_cancelled', entity: 'PayrollRun', entityId: run._id });
  res.json({ data: run });
});

/** Creates M-Pesa B2C salary payouts for the approved payroll; they still need a payout approver to send. */
router.post('/hr/payroll/:id/mpesa-payouts', requirePermission('payroll.manage'), requirePermission('payouts.request'), async (req, res) => {
  const run = await loadRun(req.params.id);
  if (run.status !== 'approved') throw unprocessable('Approve the payroll before paying it', 'NOT_APPROVED');
  const todo = run.lines.filter((l) => l.payMethod === 'mpesa' && !l.payoutId && !l.paid && (l.netCents ?? 0) >= 1000);
  const skipped: string[] = [];
  const rows: { line: (typeof todo)[number]; payout: Parameters<typeof createPayouts>[0][number] }[] = [];
  for (const l of todo) {
    // B2C pays whole shillings; any cents are paid with the next salary or in cash.
    const amount = Math.floor((l.netCents ?? 0) / 100) * 100;
    if (!l.mpesaPhone || !normalizePhone(l.mpesaPhone)) {
      skipped.push(`${l.name}: no valid M-Pesa number`);
      continue;
    }
    rows.push({ line: l, payout: { purpose: 'salary' as const, amountCents: amount, phone: l.mpesaPhone, payeeName: l.name ?? undefined, employeeId: l.employeeId, ref: { type: 'PayrollRun', id: run._id, number: run.number }, batchId: run.number } });
  }
  const created = rows.length ? await createPayouts(rows.map((r) => r.payout), req.auth!.userId) : [];
  created.forEach((p, i) => {
    rows[i].line.payoutId = p._id;
  });
  await run.save();
  await audit(req, { action: 'hr.payroll_payouts_created', entity: 'PayrollRun', entityId: run._id, details: { count: created.length, skipped: skipped.length } });
  res.status(201).json({ data: { created: created.length, totalCents: created.reduce((s, p) => s + p.amountCents, 0), batchId: run.number, skipped } });
});

/** Records salaries paid by bank or cash (or everything outstanding). */
router.post('/hr/payroll/:id/mark-paid', requirePermission('payroll.manage'), async (req, res) => {
  const body = parse(z.object({ lineIds: z.array(objectId).optional() }), req.body ?? {});
  const run = await loadRun(req.params.id);
  if (run.status !== 'approved') throw unprocessable('Approve the payroll before recording payment', 'NOT_APPROVED');
  for (const l of run.lines) {
    if (l.payoutId) continue; // M-Pesa lines are confirmed by Safaricom
    if (!body.lineIds || body.lineIds.some((id) => String(id) === String(l._id))) l.paid = true;
  }
  if (run.lines.every((l) => l.paid)) {
    run.status = 'paid';
    run.paidAt = new Date();
  }
  await run.save();
  await audit(req, { action: 'hr.payroll_marked_paid', entity: 'PayrollRun', entityId: run._id, details: { lines: body.lineIds?.length ?? 'all' } });
  res.json({ data: run });
});

/** Monthly statutory schedule: PAYE (for the iTax P10 return), SHIF, NSSF and Housing Levy per employee. */
router.get('/hr/payroll/:id/statutory', requirePermission('payroll.manage'), async (req, res) => {
  const q = parse(z.object({ format: z.enum(['json', 'csv']).default('json') }), req.query);
  const run = await loadRun(req.params.id);
  const c = (v?: number | null) => ((v ?? 0) / 100).toFixed(2);
  const rows = run.lines.map((l) => ({
    'Employee No': l.employeeNo, 'KRA PIN': l.kraPin ?? '', Name: l.name, 'ID No': l.idNumber ?? '', 'NSSF No': l.nssfNo ?? '', 'SHIF No': l.shifNo ?? '',
    'Gross pay': c(l.grossCents), 'NSSF employee': c(l.nssfCents), 'NSSF employer': c(l.nssfEmployerCents), 'SHIF': c(l.shifCents),
    'Housing levy employee': c(l.ahlCents), 'Housing levy employer': c(l.ahlEmployerCents), 'Taxable pay': c(l.taxablePayCents),
    'Tax charged': c(l.payeBeforeReliefCents), 'Personal relief': c(l.personalReliefCents), PAYE: c(l.payeCents),
  }));
  if (q.format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="statutory-${run.period}.csv"`);
    return res.send(toCsv(rows));
  }
  res.json({ data: rows, totals: run.totals, period: run.period, rules: run.rules });
});

/** Bank transfer schedule for staff paid by bank. */
router.get('/hr/payroll/:id/bank-file', requirePermission('payroll.manage'), async (req, res) => {
  const run = await loadRun(req.params.id);
  const employees = new Map((await Employee.find({ _id: { $in: run.lines.map((l) => l.employeeId) } }).lean()).map((e) => [String(e._id), e]));
  const rows = run.lines.filter((l) => l.payMethod === 'bank').map((l) => {
    const e = employees.get(String(l.employeeId));
    return { 'Employee No': l.employeeNo, Name: l.name, Bank: e?.bank?.name ?? '', Branch: e?.bank?.branch ?? '', 'Account No': e?.bank?.accountNo ?? '', Amount: ((l.netCents ?? 0) / 100).toFixed(2), Reference: `${run.number} salary ${run.period}` };
  });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="bank-${run.period}.csv"`);
  res.send(toCsv(rows));
});

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function payslipHtml(t: any, run: any, l: any) {
  const cur = t.settings?.currency ?? 'KES';
  const m = (c: number) => formatMoney(c ?? 0, cur);
  const row = (label: string, v: number, strong = false) => `<tr${strong ? ' class="b"' : ''}><td>${esc(label)}</td><td class="n">${m(v)}</td></tr>`;
  const earnings = [row(l.payType === 'monthly' ? 'Basic salary' : `Basic (${l.payType === 'daily' ? `${l.daysWorked ?? 0} days` : `${l.hoursWorked ?? 0} hours`})`, l.basicCents),
    ...(l.allowances ?? []).map((a: any) => row(a.name + (a.taxable === false ? ' (non-taxable)' : ''), a.amountCents)),
    ...(l.overtimeCents ? [row('Overtime', l.overtimeCents)] : []), ...(l.unpaidLeaveCents ? [row(`Unpaid leave (${l.unpaidLeaveDays} days)`, -l.unpaidLeaveCents)] : []), row('Gross pay', l.grossCents, true)].join('');
  const deductions = [row('NSSF', l.nssfCents), row('SHIF', l.shifCents), row('Housing levy', l.ahlCents), ...(l.pensionCents ? [row('Pension', l.pensionCents)] : []), row('PAYE', l.payeCents),
    ...(l.deductions ?? []).map((d: any) => row(d.name, d.amountCents)), ...(l.advanceRecoveryCents ? [row('Salary advance recovery', l.advanceRecoveryCents)] : [])].join('');
  return `<section class="slip"><header><div><h1>${esc(t.name)}</h1><div class="muted">${esc(t.contact?.address ?? '')}${t.settings?.taxPin ? ` · PIN ${esc(t.settings.taxPin)}` : ''}</div></div><div class="r"><h2>Payslip</h2><div>${esc(run.period)} · ${esc(run.number)}</div></div></header>
  <table class="who"><tr><td>Name</td><td>${esc(l.name)}</td><td>Employee No</td><td>${esc(l.employeeNo)}</td></tr><tr><td>Job title</td><td>${esc(l.jobTitle ?? '')}</td><td>KRA PIN</td><td>${esc(l.kraPin ?? '')}</td></tr><tr><td>NSSF No</td><td>${esc(l.nssfNo ?? '')}</td><td>SHIF No</td><td>${esc(l.shifNo ?? '')}</td></tr></table>
  <div class="cols"><table><thead><tr><th colspan="2">Earnings</th></tr></thead>${earnings}</table><table><thead><tr><th colspan="2">Deductions</th></tr></thead>${deductions}</table></div>
  <table class="tax">${row('Taxable pay', l.taxablePayCents)}${row('Tax charged', l.payeBeforeReliefCents)}${row('Personal relief', l.personalReliefCents)}</table>
  <div class="net">Net pay <span>${m(l.netCents)}</span></div><div class="muted">Paid by ${esc(l.payMethod)}${l.payMethod === 'mpesa' && l.mpesaPhone ? ` to ${esc(l.mpesaPhone)}` : ''}${l.payMethod === 'bank' && l.bankAccount ? ` to ${esc(l.bankAccount)}` : ''}. Employer also pays NSSF ${m(l.nssfEmployerCents)}, housing levy ${m(l.ahlEmployerCents)}, NITA ${m(l.nitaCents)}.</div></section>`;
}

router.get('/hr/payroll/:id/payslips', requirePermission('payroll.manage'), async (req, res) => {
  const q = parse(z.object({ lineId: objectId.optional() }), req.query);
  const run = await loadRun(req.params.id);
  const t = await runAsPlatform(() => Tenant.findById(req.tenant!._id).lean());
  const lines = run.lines.filter((l) => !q.lineId || String(l._id) === String(q.lineId));
  if (!lines.length) throw notFound('Payslip');
  res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><title>Payslips ${esc(run.period)}</title><style>
  @page { size: A5; margin: 10mm; } body { font: 12px/1.4 system-ui, Segoe UI, Roboto, sans-serif; color: #111; margin: 0; }
  .slip { page-break-after: always; padding: 6mm; max-width: 148mm; margin: 0 auto; } header { display: flex; justify-content: space-between; border-bottom: 2px solid #0f766e; margin-bottom: 8px; }
  h1 { font-size: 16px; margin: 0; color: #0f766e; } h2 { font-size: 14px; margin: 0; } .r { text-align: right; } .muted { color: #555; font-size: 11px; }
  table { width: 100%; border-collapse: collapse; margin: 6px 0; } td, th { padding: 3px 4px; border-bottom: 1px solid #eee; text-align: left; } .n { text-align: right; font-variant-numeric: tabular-nums; }
  .b td { font-weight: 600; } .cols { display: flex; gap: 10px; } .cols table { flex: 1; } .who td:nth-child(odd) { color: #555; width: 18%; }
  .net { font-size: 16px; font-weight: 700; display: flex; justify-content: space-between; border-top: 2px solid #111; padding-top: 6px; margin-top: 6px; }
  </style></head><body>${lines.map((l) => payslipHtml(t, run, l)).join('')}<script>window.onload=()=>window.print()</script></body></html>`);
});

export const hrRoutes = router;
