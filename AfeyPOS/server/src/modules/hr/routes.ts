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
import { AttendanceCorrection, AttendanceRecord, Applicant, BiometricDevice, Employee, EmployeeAsset, EmployeeDocument, EmployeeHistory, EmployeeLoan, EmployeeSchedule, HRAnnouncement, HRModuleSetting, HRRequest, LeaveRequest, PayrollRuleSet, PayrollRun, Payout, PerformanceReview, RawAttendanceEvent, SalaryAdvance, ShiftTemplate, Tenant, TrainingAssignment, TrainingCourse, User, Vacancy } from '../../models/index.js';
import { idParam, objectId, pagination, parse, positiveCents, escapeRegex } from '../../http/validate.js';
import { canSelfApprove, requirePermission, requireRole, signedIn, assertBranchAccess } from '../../http/auth.js';
import { AppError, badRequest, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { audit } from '../../lib/audit.js';
import { nextDocumentNumber } from '../../lib/numbering.js';
import { toCsv } from '../../lib/csv.js';
import { runAsPlatform } from '../../lib/context.js';
import { normalizePhone } from '../../lib/phone.js';
import { withTransaction } from '../../db/connection.js';
import { nextEmployeeNo } from '../staff/cards.js';
import { createPayouts } from '../payments/payouts.js';
import { attendanceSummary, buildLines, employeesFor, lastEffectiveAttendanceKind, leaveBalance, leaveDays, monthBounds, runTotals, RULES_NAME, userNameMap, type LineInput } from './payroll.js';
import { defaultRulesForPeriod, KENYA_2025, type KenyaRules } from './statutory.js';

const router = Router();

const money = z.number().int().min(0);
const item = z.object({ name: z.string().trim().min(1).max(60), amountCents: money });
const employeeSchema = z.object({
  userId: objectId.nullable().optional(),
  employeeNo: z.string().trim().max(30).optional(),
  name: z.string().trim().min(2).max(120),
  idNumber: z.string().trim().max(20).optional(),
  passportNumber: z.string().trim().max(30).optional(),
  kraPin: z.string().trim().toUpperCase().regex(/^[AP]\d{9}[A-Z]$/, 'KRA PIN looks like A123456789B').or(z.literal('')).optional(),
  nssfNo: z.string().trim().max(20).optional(),
  shifNo: z.string().trim().max(20).optional(),
  phone: z.string().trim().max(20).optional(),
  email: z.string().trim().email().or(z.literal('')).optional(),
  dateOfBirth: z.coerce.date().optional(),
  gender: z.enum(['female', 'male', 'other']).nullable().optional(),
  address: z.string().trim().max(240).optional(),
  photoFileId: z.string().regex(/^[a-f0-9]{32}\.(png|jpg|webp|pdf)$/i).nullable().optional(),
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
  insurancePremiumCents: money.default(0),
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
  nextOfKin: z.object({ name: z.string().max(80).optional(), relationship: z.string().max(40).optional(), phone: z.string().max(20).optional(), address: z.string().max(240).optional() }).optional(),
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
  res.json({ data: { ...e, manager, leave, advances, leaveRequests, history, attendance: { period, hours: att?.hours ?? 0, days: att?.days ?? 0, clockedIn: att?.open ?? false }, payslips: payslips.map((p) => ({ runId: p._id, number: p.line?.payslipNumber ?? p.number, period: p.period, status: p.status, lineId: p.line?._id, grossCents: p.line?.grossCents, netCents: p.line?.netCents })) } });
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
  const [att, assignments, approvedLeaves] = await Promise.all([
    attendanceSummary(employees.map((e) => e.userId!), start, end),
    EmployeeSchedule.find({ employeeId: { $in: employees.map((e) => e._id) }, effectiveFrom: { $lt: end }, $or: [{ effectiveTo: null }, { effectiveTo: { $gte: start } }] }).lean(),
    LeaveRequest.find({ employeeId: { $in: employees.map((e) => e._id) }, status: 'approved', from: { $lt: end }, to: { $gte: start } }).lean(),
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
    const approvedLeaveDates = new Set<string>();
    for (let offset = 0; offset < daysElapsed; offset += 1) {
      const day = new Date(periodStartDay + offset * 24 * 3600_000);
      const dayKey = day.toISOString().slice(0, 10);
      const assignment = employeeSchedules.find((x) => {
        const from = new Date(x.effectiveFrom).toISOString().slice(0, 10);
        const to = x.effectiveTo ? new Date(x.effectiveTo).toISOString().slice(0, 10) : null;
        return dayKey >= from && (!to || dayKey <= to);
      });
      const shift = assignment?.templateSnapshot?.days?.find((d) => d.dayOfWeek === day.getUTCDay());
      if (shift?.working) {
        const onApprovedLeave = approvedLeaves.some((leave) => String(leave.employeeId) === String(e._id) && dayKey >= new Date(leave.from).toISOString().slice(0, 10) && dayKey <= new Date(leave.to).toISOString().slice(0, 10));
        if (onApprovedLeave) approvedLeaveDates.add(dayKey);
        else expectedDates.add(dayKey);
      }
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
      approvedLeaveDays: approvedLeaveDates.size,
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

async function ownEmployee(userId: unknown) {
  const employee = await Employee.findOne({ userId }).lean();
  if (!employee) throw notFound('Employee profile linked to this login');
  return employee;
}

router.get('/hr/me', signedIn('employee self-service'), async (req, res) => {
  const employee = await ownEmployee(req.auth!.userId);
  const now = new Date();
  const period = new Date(now.getTime() + 3 * 3600_000).toISOString().slice(0, 7);
  const { start, end } = monthBounds(period);
  const [balance, attendance, leave, advances, loans, assets, schedules, requests, reviews, announcements, training] = await Promise.all([
    leaveBalance(employee), attendanceSummary([employee.userId!], start, end),
    LeaveRequest.find({ employeeId: employee._id }).sort({ from: -1 }).limit(30).lean(),
    SalaryAdvance.find({ employeeId: employee._id }).sort({ createdAt: -1 }).limit(20).lean(),
    EmployeeLoan.find({ employeeId: employee._id }).sort({ createdAt: -1 }).limit(20).lean(),
    EmployeeAsset.find({ employeeId: employee._id, returnedAt: null }).sort({ assignedAt: -1 }).lean(),
    EmployeeSchedule.find({ employeeId: employee._id, effectiveFrom: { $lte: now }, $or: [{ effectiveTo: null }, { effectiveTo: { $gte: now } }] }).sort({ effectiveFrom: -1 }).lean(),
    HRRequest.find({ employeeId: employee._id }).sort({ createdAt: -1 }).limit(30).lean(),
    PerformanceReview.find({ employeeId: employee._id, status: { $in: ['submitted', 'acknowledged'] } }).sort({ periodStart: -1 }).limit(10).lean(),
    HRAnnouncement.find({ published: true, $and: [{ $or: [{ publishAt: null }, { publishAt: { $lte: now } }] }, { $or: [{ expiresAt: null }, { expiresAt: { $gte: now } }] }, { $or: [{ branchIds: { $size: 0 } }, { branchIds: employee.branchId }] }] }).sort({ publishAt: -1 }).limit(20).lean(),
    TrainingAssignment.find({ employeeId: employee._id }).sort({ dueAt: 1 }).limit(50).lean(),
  ]);
  const payslips = await PayrollRun.aggregate([
    { $match: { status: { $in: ['approved', 'paid'] }, 'lines.employeeId': employee._id } },
    { $sort: { period: -1 } }, { $limit: 24 },
    { $project: { number: 1, period: 1, status: 1, line: { $first: { $filter: { input: '$lines', cond: { $eq: ['$$this.employeeId', employee._id] } } } } } },
  ]);
  const events = await AttendanceRecord.find({ userId: employee.userId, at: { $gte: start, $lt: end } }).sort({ at: -1 }).limit(100).lean();
  const manager = employee.managerId ? await Employee.findById(employee.managerId, { name: 1 }).lean() : null;
  res.json({ data: {
    profile: { _id: employee._id, employeeNo: employee.employeeNo, name: employee.name, phone: employee.phone, email: employee.email, address: employee.address, department: employee.department, jobTitle: employee.jobTitle, branchId: employee.branchId, manager, startDate: employee.startDate, status: employee.status },
    leave: balance, attendance: { period, summary: attendance.get(String(employee.userId)), events }, leaveRequests: leave, advances, loans, assets, schedules, requests, reviews, announcements, training,
    payslips: payslips.map((p) => ({ runId: p._id, number: p.line?.payslipNumber ?? p.number, period: p.period, status: p.status, lineId: p.line?._id, grossCents: p.line?.grossCents, netCents: p.line?.netCents })),
  } });
});

router.patch('/hr/me/profile', signedIn('employee self-service'), async (req, res) => {
  const body = parse(z.object({ phone: z.string().trim().max(20).optional(), email: z.string().trim().email().or(z.literal('')).optional(), address: z.string().trim().max(240).optional(), emergencyContact: z.object({ name: z.string().max(80).optional(), relationship: z.string().max(40).optional(), phone: z.string().max(20).optional() }).optional(), nextOfKin: z.object({ name: z.string().max(80).optional(), relationship: z.string().max(40).optional(), phone: z.string().max(20).optional(), address: z.string().max(240).optional() }).optional() }), req.body);
  const employee = await Employee.findOne({ userId: req.auth!.userId });
  if (!employee) throw notFound('Employee profile linked to this login');
  Object.assign(employee, { ...body, ...(body.email === '' ? { email: undefined } : {}) });
  await employee.save();
  await audit(req, { action: 'hr.employee_self_profile_updated', entity: 'Employee', entityId: employee._id, details: { fields: Object.keys(body) } });
  res.json({ data: { name: employee.name, phone: employee.phone, email: employee.email, address: employee.address, emergencyContact: employee.emergencyContact, nextOfKin: employee.nextOfKin } });
});

const punchSchema = z.object({ latitude: z.number().min(-90).max(90).optional(), longitude: z.number().min(-180).max(180).optional() }).refine((p) => (p.latitude === undefined) === (p.longitude === undefined), { message: 'Send both GPS coordinates or neither' });
router.post('/hr/me/clock', signedIn('employee mobile clock'), async (req, res) => {
  const body = parse(punchSchema, req.body ?? {});
  const employee = await ownEmployee(req.auth!.userId);
  if (employee.status !== 'active') throw unprocessable('Only active employees can clock in', 'EMPLOYEE_INACTIVE');
  const previous = await lastEffectiveAttendanceKind(employee.userId!);
  const kind = previous === 'clock_in' ? 'clock_out' : 'clock_in';
  const at = new Date();
  const last = await AttendanceRecord.findOne({ userId: employee.userId }).sort({ at: -1 }).lean();
  if (last && Date.now() - new Date(last.at).getTime() < 30_000 && last.kind === kind) throw unprocessable('A punch was recorded moments ago; wait before clocking again', 'DUPLICATE_PUNCH');
  const event = await AttendanceRecord.create({ userId: employee.userId, kind, method: 'mobile', source: 'mobile', branchId: employee.branchId, latitude: body.latitude, longitude: body.longitude, at });
  await audit(req, { action: `hr.attendance_${kind}_mobile`, entity: 'AttendanceRecord', entityId: event._id, details: { branchId: employee.branchId, gpsCaptured: body.latitude !== undefined } });
  res.status(201).json({ data: event });
});

router.post('/hr/me/leave', signedIn('employee leave application'), async (req, res) => {
  const body = parse(z.object({ type: z.enum(['annual', 'sick', 'maternity', 'paternity', 'compassionate', 'unpaid']), from: z.coerce.date(), to: z.coerce.date(), days: z.number().positive().max(120).optional(), reason: z.string().trim().max(300).optional() }), req.body);
  if (body.to < body.from) throw badRequest('The leave ends before it starts');
  const employee = await ownEmployee(req.auth!.userId);
  const days = body.days ?? leaveDays(body.from, body.to);
  if (body.type === 'annual') {
    const balance = await leaveBalance(employee, body.from.getUTCFullYear());
    if (days > balance.available - balance.pending) throw unprocessable(`Only ${Math.max(0, balance.available - balance.pending)} annual leave days are available`, 'LEAVE_EXCEEDS_BALANCE');
  }
  const leave = await LeaveRequest.create({ ...body, employeeId: employee._id, days, requestedBy: req.auth!.userId });
  await audit(req, { action: 'hr.leave_requested', entity: 'LeaveRequest', entityId: leave._id, details: { type: body.type, days, selfService: true } });
  res.status(201).json({ data: leave });
});

router.post('/hr/me/advance', signedIn('employee salary advance request'), async (req, res) => {
  const body = parse(z.object({ amountCents: positiveCents, installmentCents: positiveCents.optional(), reason: z.string().trim().min(3).max(300), payMethod: z.enum(['mpesa', 'cash', 'bank']).default('cash') }), req.body);
  const employee = await ownEmployee(req.auth!.userId);
  const advance = await SalaryAdvance.create({ ...body, employeeId: employee._id, installmentCents: Math.min(body.installmentCents ?? body.amountCents, body.amountCents), number: await nextDocumentNumber('advance', 'ADV', new Date(), req.tenant?.settings?.timezone ?? 'Africa/Nairobi'), requestedBy: req.auth!.userId });
  await audit(req, { action: 'hr.advance_requested', entity: 'SalaryAdvance', entityId: advance._id, details: { amountCents: advance.amountCents, selfService: true } });
  res.status(201).json({ data: advance });
});

router.post('/hr/me/loan', signedIn('employee loan request'), async (req, res) => {
  const body = parse(z.object({ principalCents: positiveCents, installmentCents: positiveCents, reason: z.string().trim().min(8).max(500), payMethod: z.enum(['mpesa', 'cash', 'bank']).default('cash') }), req.body);
  if (body.installmentCents > body.principalCents) throw badRequest('The installment cannot exceed the principal');
  const employee = await ownEmployee(req.auth!.userId);
  const loan = await EmployeeLoan.create({ ...body, employeeId: employee._id, number: await nextDocumentNumber('employee-loan', 'LOAN', new Date(), req.tenant?.settings?.timezone ?? 'Africa/Nairobi'), requestedBy: req.auth!.userId });
  await audit(req, { action: 'hr.loan_requested', entity: 'EmployeeLoan', entityId: loan._id, details: { principalCents: loan.principalCents, selfService: true } });
  res.status(201).json({ data: loan });
});

const correctionInput = z.discriminatedUnion('action', [
  z.object({ action: z.literal('add'), employeeId: objectId.optional(), kind: z.enum(['clock_in', 'clock_out']), at: z.coerce.date(), reason: z.string().trim().min(8).max(300) }),
  z.object({ action: z.literal('void'), employeeId: objectId.optional(), targetEventId: objectId, reason: z.string().trim().min(8).max(300) }),
]);

async function createCorrection(requester: unknown, body: z.infer<typeof correctionInput>, self: boolean) {
  if (!self && !body.employeeId) throw badRequest('Select an employee for the correction');
  const employee = self ? await ownEmployee(requester) : await Employee.findById(body.employeeId).lean();
  if (!employee) throw notFound('Employee');
  if (!employee.userId) throw unprocessable('Link this employee to a staff login before correcting attendance', 'NO_EMPLOYEE_LOGIN');
  let targetEventId: unknown;
  if (body.action === 'void') {
    const target = await AttendanceRecord.findOne({ _id: body.targetEventId, userId: employee.userId }).lean();
    if (!target) throw notFound('Attendance event for this employee');
    targetEventId = target._id;
    const prior = await AttendanceCorrection.findOne({ action: 'void', targetEventId, status: { $in: ['pending', 'approved'] } }).lean();
    if (prior) throw unprocessable('This punch already has a pending or approved void request', 'DUPLICATE_CORRECTION');
  } else {
    if (body.at > new Date()) throw badRequest('Attendance corrections cannot be in the future');
    const nearDup = await AttendanceCorrection.findOne({ userId: employee.userId, action: 'add', kind: body.kind, at: body.at, status: { $in: ['pending', 'approved'] } }).lean();
    if (nearDup) throw unprocessable('A correction for this punch already exists', 'DUPLICATE_CORRECTION');
  }
  return AttendanceCorrection.create({ employeeId: employee._id, userId: employee.userId, branchId: employee.branchId, action: body.action, ...(body.action === 'add' ? { kind: body.kind, at: body.at, method: self ? 'mobile' : 'admin' } : { targetEventId }), reason: body.reason, requestedBy: requester });
}

router.post('/hr/me/corrections', signedIn('employee attendance corrections'), async (req, res) => {
  const body = parse(correctionInput, req.body);
  const correction = await createCorrection(req.auth!.userId, body, true);
  await audit(req, { action: 'hr.attendance_correction_requested', entity: 'AttendanceCorrection', entityId: correction._id, details: { action: correction.action, employeeId: correction.employeeId } });
  res.status(201).json({ data: correction });
});

router.get('/hr/attendance/corrections', requirePermission('hr.manage'), async (req, res) => {
  const q = parse(z.object({ status: z.enum(['pending', 'approved', 'rejected', 'all']).default('pending') }), req.query);
  const filter = q.status === 'all' ? {} : { status: q.status };
  const rows = await AttendanceCorrection.find(filter).sort({ createdAt: -1 }).limit(500).lean();
  const [employees, users] = await Promise.all([
    Employee.find({ _id: { $in: rows.map((r) => r.employeeId) } }, { name: 1, employeeNo: 1 }).lean(),
    User.find({ _id: { $in: rows.flatMap((r) => [r.requestedBy, r.decidedBy].filter(Boolean)) } }, { name: 1 }).lean(),
  ]);
  const employeeMap = new Map(employees.map((e) => [String(e._id), e]));
  const userMap = new Map(users.map((u) => [String(u._id), u.name]));
  res.json({ data: rows.map((r) => ({ ...r, employee: employeeMap.get(String(r.employeeId)), requestedByName: userMap.get(String(r.requestedBy)), decidedByName: r.decidedBy ? userMap.get(String(r.decidedBy)) : undefined })) });
});

router.post('/hr/attendance/corrections', requirePermission('hr.manage'), async (req, res) => {
  const body = parse(correctionInput, req.body);
  const correction = await createCorrection(req.auth!.userId, body, false);
  await audit(req, { action: 'hr.attendance_correction_requested', entity: 'AttendanceCorrection', entityId: correction._id, details: { action: correction.action, employeeId: correction.employeeId } });
  res.status(201).json({ data: correction });
});

router.post('/hr/attendance/corrections/:id/decide', requirePermission('hr.manage'), async (req, res) => {
  const body = parse(z.object({ approve: z.boolean(), note: z.string().trim().max(300).optional() }), req.body);
  const correction = await AttendanceCorrection.findOne({ _id: idParam(req.params.id), status: 'pending' });
  if (!correction) throw unprocessable('This correction has already been decided', 'ALREADY_DECIDED');
  if (String(correction.requestedBy) === String(req.auth!.userId)) throw forbidden('The requester cannot decide their own attendance correction');
  correction.status = body.approve ? 'approved' : 'rejected'; correction.decidedBy = req.auth!.userId; correction.decidedAt = new Date(); correction.decisionNote = body.note;
  await correction.save();
  await audit(req, { action: body.approve ? 'hr.attendance_correction_approved' : 'hr.attendance_correction_rejected', entity: 'AttendanceCorrection', entityId: correction._id, details: { employeeId: correction.employeeId } });
  res.json({ data: correction });
});

router.post('/hr/attendance/terminal-events/import', requirePermission('hr.manage'), async (req, res) => {
  const body = parse(z.object({ deviceId: objectId, events: z.array(z.object({ externalId: z.string().trim().min(1).max(160), employeeNo: z.string().trim().min(1).max(40), kind: z.enum(['clock_in', 'clock_out']), at: z.coerce.date(), method: z.enum(['fingerprint', 'card', 'rfid', 'pin', 'qr']).optional(), raw: z.record(z.string(), z.unknown()).optional() })).min(1).max(2000) }), req.body);
  const device = await BiometricDevice.findById(body.deviceId);
  if (!device || !device.active) throw notFound('Active attendance device');
  const result = { imported: 0, duplicates: 0, unmatched: 0 };
  for (const event of body.events) {
    try {
      const raw = await RawAttendanceEvent.create({ deviceId: device._id, branchId: device.branchId, externalId: event.externalId, employeeCode: event.employeeNo, kind: event.kind, at: event.at, method: event.method, raw: event.raw, status: 'pending' });
      const employee = await Employee.findOne({ employeeNo: event.employeeNo, ...(device.branchId ? { branchId: device.branchId } : {}) }).lean();
      if (employee?.userId) {
        const attendance = await AttendanceRecord.create({ userId: employee.userId, kind: event.kind, method: event.method ?? 'rfid', source: 'device', deviceId: device._id, branchId: employee.branchId ?? device.branchId, at: event.at });
        raw.status = 'matched'; raw.userId = employee.userId; raw.attendanceId = attendance._id; await raw.save();
        result.imported += 1;
      } else {
        raw.error = employee ? 'Employee has no linked AfeyPOS login' : 'No employee matches this employee number and branch';
        await raw.save(); result.unmatched += 1;
      }
    } catch (err: any) {
      if (err?.code === 11000) { result.duplicates += 1; continue; }
      throw err;
    }
  }
  device.lastSyncAt = new Date(); device.lastSeenAt = new Date(); device.lastError = result.unmatched ? `${result.unmatched} event(s) need employee matching` : undefined; await device.save();
  await audit(req, { action: 'hr.attendance_events_imported', entity: 'BiometricDevice', entityId: device._id, details: result });
  res.status(201).json({ data: result });
});

router.post('/hr/attendance/terminal-events/reconcile', requirePermission('hr.manage'), async (_req, res) => {
  const pending = await RawAttendanceEvent.find({ status: 'pending' }).sort({ at: 1 }).limit(1000);
  let matched = 0;
  for (const raw of pending) {
    const employee = await Employee.findOne({ employeeNo: raw.employeeCode, ...(raw.branchId ? { branchId: raw.branchId } : {}) }).lean();
    if (!employee?.userId || !raw.kind) continue;
    const attendance = await AttendanceRecord.create({ userId: employee.userId, kind: raw.kind, method: raw.method ?? 'rfid', source: 'device', deviceId: raw.deviceId, branchId: employee.branchId ?? raw.branchId, at: raw.at });
    raw.status = 'matched'; raw.userId = employee.userId; raw.attendanceId = attendance._id; raw.error = undefined; await raw.save(); matched += 1;
  }
  res.json({ data: { checked: pending.length, matched } });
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
router.get('/hr/loans', requirePermission('hr.manage'), async (req, res) => {
  const q = parse(z.object({ status: z.string().optional(), employeeId: objectId.optional() }), req.query);
  const filter: Record<string, unknown> = {};
  if (q.status) filter.status = q.status;
  if (q.employeeId) filter.employeeId = q.employeeId;
  const rows = await EmployeeLoan.find(filter).sort({ createdAt: -1 }).limit(500).lean();
  const employees = await Employee.find({ _id: { $in: rows.map((r) => r.employeeId) } }, { name: 1, employeeNo: 1 }).lean();
  const names = new Map(employees.map((e) => [String(e._id), e]));
  res.json({ data: rows.map((r) => ({ ...r, employee: names.get(String(r.employeeId)), outstandingCents: Math.max(0, r.principalCents - r.repaidCents) })) });
});

router.post('/hr/loans', requirePermission('hr.manage'), async (req, res) => {
  const body = parse(z.object({ employeeId: objectId, principalCents: positiveCents, installmentCents: positiveCents, reason: z.string().trim().min(8).max(500), payMethod: z.enum(['mpesa', 'cash', 'bank']).default('cash') }), req.body);
  if (body.installmentCents > body.principalCents) throw badRequest('The installment cannot exceed the principal');
  const employee = await Employee.findById(body.employeeId).lean();
  if (!employee) throw notFound('Employee');
  const loan = await EmployeeLoan.create({ ...body, number: await nextDocumentNumber('employee-loan', 'LOAN', new Date(), req.tenant?.settings?.timezone ?? 'Africa/Nairobi'), requestedBy: req.auth!.userId });
  await audit(req, { action: 'hr.loan_requested', entity: 'EmployeeLoan', entityId: loan._id, details: { principalCents: loan.principalCents } });
  res.status(201).json({ data: loan });
});

router.post('/hr/loans/:id/approve', requirePermission('payroll.approve'), async (req, res) => {
  const body = parse(z.object({ approve: z.boolean(), note: z.string().trim().max(300).optional() }), req.body);
  const loan = await EmployeeLoan.findOne({ _id: idParam(req.params.id), status: 'requested' });
  if (!loan) throw unprocessable('Only a requested loan can be decided', 'NOT_REQUESTED');
  if (String(loan.requestedBy) === String(req.auth!.userId) && !canSelfApprove(req)) throw forbidden('Another person must approve a loan you requested');
  loan.status = body.approve ? 'approved' : 'rejected'; loan.approvedBy = req.auth!.userId; loan.approvedAt = new Date();
  await loan.save();
  await audit(req, { action: body.approve ? 'hr.loan_approved' : 'hr.loan_rejected', entity: 'EmployeeLoan', entityId: loan._id, details: { note: body.note } });
  res.json({ data: loan });
});

router.post('/hr/loans/:id/pay', requirePermission('payroll.manage'), async (req, res) => {
  const loan = await EmployeeLoan.findById(idParam(req.params.id));
  if (!loan || loan.status !== 'approved') throw unprocessable('Only an approved loan can be paid', 'NOT_APPROVED');
  if (loan.payMethod === 'mpesa') {
    if (loan.payoutId) throw unprocessable('A payout already exists for this loan', 'ALREADY_PAYING');
    const employee = await Employee.findById(loan.employeeId).lean();
    if (!employee) throw notFound('Employee');
    const [payout] = await createPayouts([{ purpose: 'salary', amountCents: loan.principalCents, phone: employee.mpesaPhone ?? employee.phone ?? '', payeeName: employee.name, employeeId: employee._id, ref: { type: 'EmployeeLoan', id: loan._id, number: loan.number } }], req.auth!.userId);
    loan.payoutId = payout._id;
    await loan.save();
    await audit(req, { action: 'hr.loan_payout_created', entity: 'EmployeeLoan', entityId: loan._id, details: { payoutId: payout._id } });
    return res.json({ data: loan, payout });
  }
  loan.status = 'paid'; loan.paidAt = new Date();
  await loan.save();
  await audit(req, { action: 'hr.loan_paid', entity: 'EmployeeLoan', entityId: loan._id, details: { method: loan.payMethod } });
  res.json({ data: loan });
});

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
  const a = await SalaryAdvance.create({ ...body, installmentCents: Math.min(body.installmentCents ?? body.amountCents, body.amountCents), number: await nextDocumentNumber('advance', 'ADV', new Date(), req.tenant?.settings?.timezone ?? 'Africa/Nairobi'), requestedBy: req.auth!.userId });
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

// ---------- optional HR modules ----------
const HR_FEATURES = ['recruitment', 'performance', 'assets', 'training', 'documents', 'announcements', 'requests'] as const;
type HrFeature = (typeof HR_FEATURES)[number];
async function assertHRFeature(feature: HrFeature) {
  const row = await HRModuleSetting.findOne({ key: feature }).lean();
  if (row?.enabled === false) throw new AppError(403, 'HR_FEATURE_DISABLED', `Enable the ${feature} module in HR settings before using it.`);
}

router.get('/hr/modules', requirePermission('hr.manage'), async (_req, res) => {
  const rows = await HRModuleSetting.find({ key: { $in: HR_FEATURES } }).lean();
  const saved = new Map(rows.map((r) => [r.key, r.enabled]));
  res.json({ data: HR_FEATURES.map((key) => ({ key, enabled: saved.get(key) ?? true })) });
});

router.patch('/hr/modules/:key', requirePermission('settings.manage'), async (req, res) => {
  const key = z.enum(HR_FEATURES).parse(req.params.key);
  const body = parse(z.object({ enabled: z.boolean() }), req.body);
  const row = await HRModuleSetting.findOneAndUpdate({ key }, { $set: body }, { upsert: true, new: true, setDefaultsOnInsert: true });
  await audit(req, { action: 'hr.module_updated', entity: 'HRModuleSetting', entityId: row._id, details: { key, enabled: row.enabled } });
  res.json({ data: row });
});

router.get('/hr/vacancies', requirePermission('hr.manage'), async (req, res) => {
  await assertHRFeature('recruitment');
  const q = parse(z.object({ status: z.enum(['open', 'closed', 'all']).default('open') }), req.query);
  res.json({ data: await Vacancy.find(q.status === 'all' ? {} : { status: q.status }).sort({ createdAt: -1 }).limit(300).lean() });
});

router.post('/hr/vacancies', requirePermission('hr.manage'), async (req, res) => {
  await assertHRFeature('recruitment');
  const body = parse(z.object({ title: z.string().trim().min(2).max(120), department: z.string().trim().max(60).optional(), branchId: objectId.nullable().optional(), description: z.string().max(5000).optional(), requirements: z.array(z.string().trim().min(2).max(200)).max(30).default([]), closesAt: z.coerce.date().optional() }), req.body);
  if (body.branchId) assertBranchAccess(req, body.branchId);
  const vacancy = await Vacancy.create({ ...body, createdBy: req.auth!.userId });
  await audit(req, { action: 'hr.vacancy_created', entity: 'Vacancy', entityId: vacancy._id });
  res.status(201).json({ data: vacancy });
});

router.patch('/hr/vacancies/:id', requirePermission('hr.manage'), async (req, res) => {
  const body = parse(z.object({ status: z.enum(['open', 'closed']), closesAt: z.coerce.date().nullable().optional() }), req.body);
  const vacancy = await Vacancy.findById(idParam(req.params.id));
  if (!vacancy) throw notFound('Vacancy');
  Object.assign(vacancy, body); await vacancy.save();
  await audit(req, { action: 'hr.vacancy_updated', entity: 'Vacancy', entityId: vacancy._id, details: body });
  res.json({ data: vacancy });
});

router.get('/hr/applicants', requirePermission('hr.manage'), async (req, res) => {
  await assertHRFeature('recruitment');
  const q = parse(z.object({ stage: z.string().optional(), vacancyId: objectId.optional() }), req.query);
  const filter: Record<string, unknown> = {};
  if (q.stage) filter.stage = q.stage;
  if (q.vacancyId) filter.vacancyId = q.vacancyId;
  const rows = await Applicant.find(filter).sort({ createdAt: -1 }).limit(500).lean();
  const vacancies = await Vacancy.find({ _id: { $in: rows.map((r) => r.vacancyId).filter(Boolean) } }, { title: 1 }).lean();
  const map = new Map(vacancies.map((v) => [String(v._id), v.title]));
  res.json({ data: rows.map((r) => ({ ...r, vacancyTitle: r.vacancyId ? map.get(String(r.vacancyId)) : undefined })) });
});

router.post('/hr/applicants', requirePermission('hr.manage'), async (req, res) => {
  await assertHRFeature('recruitment');
  const body = parse(z.object({ name: z.string().trim().min(2).max(120), email: z.string().trim().email().optional(), phone: z.string().trim().max(20).optional(), vacancyId: objectId.optional(), cvFileId: z.string().regex(/^[a-f0-9]{32}\.(png|jpg|webp|pdf)$/i).optional(), notes: z.string().max(2000).optional() }), req.body);
  if (body.vacancyId && !(await Vacancy.exists({ _id: body.vacancyId, status: 'open' }))) throw notFound('Open vacancy');
  const applicant = await Applicant.create({ ...body, createdBy: req.auth!.userId });
  await audit(req, { action: 'hr.applicant_created', entity: 'Applicant', entityId: applicant._id });
  res.status(201).json({ data: applicant });
});

router.patch('/hr/applicants/:id', requirePermission('hr.manage'), async (req, res) => {
  await assertHRFeature('recruitment');
  const body = parse(z.object({ stage: z.enum(['applied', 'screening', 'interview', 'offer', 'hired', 'rejected']).optional(), notes: z.string().max(2000).optional(), rating: z.number().int().min(1).max(5).nullable().optional(), interviewAt: z.coerce.date().nullable().optional(), offerCents: money.nullable().optional() }), req.body);
  const applicant = await Applicant.findById(idParam(req.params.id));
  if (!applicant) throw notFound('Applicant');
  Object.assign(applicant, body); await applicant.save();
  await audit(req, { action: 'hr.applicant_updated', entity: 'Applicant', entityId: applicant._id, details: { fields: Object.keys(body) } });
  res.json({ data: applicant });
});

router.post('/hr/applicants/:id/hire', requirePermission('hr.manage'), async (req, res) => {
  await assertHRFeature('recruitment');
  const applicant = await Applicant.findById(idParam(req.params.id));
  if (!applicant || applicant.stage === 'hired') throw unprocessable('Applicant is unavailable or has already been hired', 'APPLICANT_NOT_HIREABLE');
  const body = parse(employeeSchema.extend({ name: z.string().trim().min(2).max(120).optional() }), req.body);
  const employee = await Employee.create({ ...body, name: body.name ?? applicant.name, email: body.email ?? applicant.email, phone: body.phone ?? applicant.phone, employeeNo: body.employeeNo ?? await nextEmployeeNo() });
  applicant.stage = 'hired'; applicant.convertedEmployeeId = employee._id; await applicant.save();
  await audit(req, { action: 'hr.applicant_hired', entity: 'Applicant', entityId: applicant._id, details: { employeeId: employee._id } });
  res.status(201).json({ data: { applicant, employee } });
});

router.get('/hr/reviews', requirePermission('hr.manage'), async (req, res) => {
  await assertHRFeature('performance');
  const q = parse(z.object({ employeeId: objectId.optional() }), req.query);
  res.json({ data: await PerformanceReview.find(q.employeeId ? { employeeId: q.employeeId } : {}).sort({ periodStart: -1 }).limit(500).lean() });
});

router.post('/hr/reviews', requirePermission('hr.manage'), async (req, res) => {
  await assertHRFeature('performance');
  const body = parse(z.object({ employeeId: objectId, periodStart: z.coerce.date(), periodEnd: z.coerce.date(), targets: z.array(z.object({ title: z.string().trim().min(2).max(100), measure: z.string().max(100).optional(), target: z.string().max(200).optional(), result: z.string().max(200).optional(), rating: z.number().min(1).max(5).optional() })).max(30).default([]), feedback: z.string().max(3000).optional(), recommendation: z.enum(['none', 'development', 'promotion', 'disciplinary_review']).default('none'), status: z.enum(['draft', 'submitted']).default('draft') }), req.body);
  if (body.periodEnd < body.periodStart) throw badRequest('Review end date must be after the start date');
  if (!(await Employee.exists({ _id: body.employeeId }))) throw notFound('Employee');
  const review = await PerformanceReview.create({ ...body, reviewerId: req.auth!.userId });
  await audit(req, { action: 'hr.performance_review_created', entity: 'PerformanceReview', entityId: review._id, details: { employeeId: review.employeeId, status: review.status } });
  res.status(201).json({ data: review });
});

router.post('/hr/me/reviews/:id/acknowledge', signedIn('employee performance review acknowledgement'), async (req, res) => {
  const employee = await ownEmployee(req.auth!.userId);
  const review = await PerformanceReview.findOne({ _id: idParam(req.params.id), employeeId: employee._id, status: 'submitted' });
  if (!review) throw notFound('Submitted performance review');
  review.status = 'acknowledged'; review.acknowledgedAt = new Date(); await review.save();
  await audit(req, { action: 'hr.performance_review_acknowledged', entity: 'PerformanceReview', entityId: review._id });
  res.json({ data: review });
});

router.get('/hr/assets', requirePermission('hr.manage'), async (req, res) => {
  await assertHRFeature('assets');
  const q = parse(z.object({ employeeId: objectId.optional(), active: z.enum(['true', 'false']).optional() }), req.query);
  const filter: Record<string, unknown> = {};
  if (q.employeeId) filter.employeeId = q.employeeId;
  if (q.active === 'true') filter.returnedAt = null;
  if (q.active === 'false') filter.returnedAt = { $ne: null };
  const rows = await EmployeeAsset.find(filter).sort({ assignedAt: -1 }).limit(1000).lean();
  const employees = await Employee.find({ _id: { $in: rows.map((r) => r.employeeId) } }, { name: 1, employeeNo: 1 }).lean();
  const map = new Map(employees.map((e) => [String(e._id), e]));
  res.json({ data: rows.map((r) => ({ ...r, employee: map.get(String(r.employeeId)) })) });
});

router.post('/hr/assets', requirePermission('hr.manage'), async (req, res) => {
  await assertHRFeature('assets');
  const body = parse(z.object({ employeeId: objectId, name: z.string().trim().min(2).max(120), category: z.string().trim().min(2).max(60), serialNumber: z.string().trim().max(100).optional(), condition: z.enum(['new', 'good', 'fair', 'damaged', 'lost']).default('good'), branchId: objectId.optional(), notes: z.string().max(1000).optional() }), req.body);
  const employee = await Employee.findById(body.employeeId).lean();
  if (!employee) throw notFound('Employee');
  const asset = await EmployeeAsset.create({ ...body, branchId: body.branchId ?? employee.branchId, assignedBy: req.auth!.userId });
  await audit(req, { action: 'hr.asset_assigned', entity: 'EmployeeAsset', entityId: asset._id, details: { employeeId: employee._id, serialNumber: asset.serialNumber } });
  res.status(201).json({ data: asset });
});

router.patch('/hr/assets/:id', requirePermission('hr.manage'), async (req, res) => {
  await assertHRFeature('assets');
  const body = parse(z.object({ condition: z.enum(['new', 'good', 'fair', 'damaged', 'lost']).optional(), returnedAt: z.coerce.date().nullable().optional(), acknowledgement: z.boolean().optional(), notes: z.string().max(1000).optional() }), req.body);
  const asset = await EmployeeAsset.findById(idParam(req.params.id));
  if (!asset) throw notFound('Employee asset');
  Object.assign(asset, body); await asset.save();
  await audit(req, { action: 'hr.asset_updated', entity: 'EmployeeAsset', entityId: asset._id, details: body });
  res.json({ data: asset });
});

router.get('/hr/training', requirePermission('hr.manage'), async (_req, res) => {
  await assertHRFeature('training');
  const [courses, assignments] = await Promise.all([TrainingCourse.find({}).sort({ title: 1 }).lean(), TrainingAssignment.find({}).sort({ dueAt: 1 }).limit(1000).lean()]);
  const employees = await Employee.find({ _id: { $in: assignments.map((a) => a.employeeId) } }, { name: 1, employeeNo: 1 }).lean();
  const employeeMap = new Map(employees.map((e) => [String(e._id), e]));
  res.json({ data: { courses, assignments: assignments.map((a) => ({ ...a, employee: employeeMap.get(String(a.employeeId)) })) } });
});

router.post('/hr/training/courses', requirePermission('hr.manage'), async (req, res) => {
  await assertHRFeature('training');
  const body = parse(z.object({ title: z.string().trim().min(2).max(120), provider: z.string().max(100).optional(), description: z.string().max(2000).optional(), dueAt: z.coerce.date().optional(), certificateRequired: z.boolean().default(false) }), req.body);
  const course = await TrainingCourse.create(body);
  await audit(req, { action: 'hr.training_course_created', entity: 'TrainingCourse', entityId: course._id });
  res.status(201).json({ data: course });
});

router.post('/hr/training/assign', requirePermission('hr.manage'), async (req, res) => {
  await assertHRFeature('training');
  const body = parse(z.object({ employeeId: objectId, courseId: objectId, dueAt: z.coerce.date().optional() }), req.body);
  const [employee, course] = await Promise.all([Employee.exists({ _id: body.employeeId }), TrainingCourse.exists({ _id: body.courseId, status: 'active' })]);
  if (!employee || !course) throw notFound('Employee or active course');
  const assignment = await TrainingAssignment.findOneAndUpdate({ employeeId: body.employeeId, courseId: body.courseId }, { $setOnInsert: { ...body, assignedBy: req.auth!.userId } }, { upsert: true, new: true, setDefaultsOnInsert: true });
  await audit(req, { action: 'hr.training_assigned', entity: 'TrainingAssignment', entityId: assignment._id, details: { employeeId: body.employeeId, courseId: body.courseId } });
  res.status(201).json({ data: assignment });
});

router.patch('/hr/training/assignments/:id', requirePermission('hr.manage'), async (req, res) => {
  const body = parse(z.object({ status: z.enum(['assigned', 'in_progress', 'completed', 'waived']), certificateFileId: z.string().regex(/^[a-f0-9]{32}\.(png|jpg|webp|pdf)$/i).optional(), notes: z.string().max(1000).optional() }), req.body);
  const assignment = await TrainingAssignment.findById(idParam(req.params.id));
  if (!assignment) throw notFound('Training assignment');
  Object.assign(assignment, body, body.status === 'completed' ? { completedAt: new Date() } : {}); await assignment.save();
  await audit(req, { action: 'hr.training_assignment_updated', entity: 'TrainingAssignment', entityId: assignment._id, details: body });
  res.json({ data: assignment });
});

router.get('/hr/employees/:id/documents', requirePermission('hr.manage'), async (req, res) => {
  await assertHRFeature('documents');
  const employee = await Employee.findById(idParam(req.params.id)).lean();
  if (!employee) throw notFound('Employee');
  assertBranchAccess(req, employee.branchId);
  const rows = await EmployeeDocument.find({ employeeId: employee._id, restricted: false }).sort({ createdAt: -1 }).lean();
  res.json({ data: rows });
});

router.get('/hr/employees/:id/documents/restricted', requireRole('tenant_owner', 'business_admin'), async (req, res) => {
  const employee = await Employee.findById(idParam(req.params.id)).lean();
  if (!employee) throw notFound('Employee');
  assertBranchAccess(req, employee.branchId);
  const rows = await EmployeeDocument.find({ employeeId: employee._id, restricted: true }).sort({ createdAt: -1 }).lean();
  await audit(req, { action: 'hr.restricted_documents_accessed', entity: 'Employee', entityId: employee._id, details: { count: rows.length } });
  res.json({ data: rows });
});

router.post('/hr/employees/:id/documents', requirePermission('hr.manage'), async (req, res) => {
  await assertHRFeature('documents');
  const body = parse(z.object({ category: z.enum(['contract', 'identification', 'certificate', 'disciplinary', 'termination', 'other']), title: z.string().trim().min(2).max(120), fileId: z.string().regex(/^[a-f0-9]{32}\.(png|jpg|webp|pdf)$/i), expiresAt: z.coerce.date().nullable().optional(), notes: z.string().max(1000).optional() }), req.body);
  if (body.category === 'disciplinary' && !req.auth!.roles.some((r) => r === 'tenant_owner' || r === 'business_admin')) throw forbidden('Only owners and business administrators may attach disciplinary documents');
  const employee = await Employee.findById(idParam(req.params.id)).lean();
  if (!employee) throw notFound('Employee');
  assertBranchAccess(req, employee.branchId);
  const document = await EmployeeDocument.create({ ...body, employeeId: employee._id, restricted: body.category === 'disciplinary', uploadedBy: req.auth!.userId });
  await audit(req, { action: 'hr.employee_document_added', entity: 'EmployeeDocument', entityId: document._id, details: { employeeId: employee._id, category: document.category } });
  res.status(201).json({ data: document });
});

router.get('/hr/announcements', requirePermission('hr.manage'), async (_req, res) => {
  await assertHRFeature('announcements');
  res.json({ data: await HRAnnouncement.find({}).sort({ publishAt: -1 }).limit(300).lean() });
});

router.post('/hr/announcements', requirePermission('hr.manage'), async (req, res) => {
  await assertHRFeature('announcements');
  const body = parse(z.object({ title: z.string().trim().min(2).max(120), body: z.string().trim().min(2).max(5000), branchIds: z.array(objectId).max(100).default([]), publishAt: z.coerce.date().optional(), expiresAt: z.coerce.date().optional(), published: z.boolean().default(true) }), req.body);
  const announcement = await HRAnnouncement.create({ ...body, createdBy: req.auth!.userId });
  await audit(req, { action: 'hr.announcement_created', entity: 'HRAnnouncement', entityId: announcement._id });
  res.status(201).json({ data: announcement });
});

router.get('/hr/me/announcements', signedIn('employee announcements'), async (req, res) => {
  const employee = await ownEmployee(req.auth!.userId);
  const now = new Date();
  const filter: Record<string, unknown> = { published: true, $and: [{ $or: [{ publishAt: null }, { publishAt: { $lte: now } }] }, { $or: [{ expiresAt: null }, { expiresAt: { $gte: now } }] }, { $or: [{ branchIds: { $size: 0 } }, { branchIds: employee.branchId }] }] };
  await assertHRFeature('announcements');
  res.json({ data: await HRAnnouncement.find(filter).sort({ publishAt: -1 }).limit(100).lean() });
});

router.post('/hr/me/requests', signedIn('employee HR request'), async (req, res) => {
  const body = parse(z.object({ type: z.enum(['permission', 'expense', 'reimbursement', 'helpdesk', 'welfare', 'field_duty', 'overtime', 'other']), title: z.string().trim().min(2).max(120), details: z.string().max(2000).optional(), amountCents: positiveCents.optional(), hours: z.number().positive().max(48).optional(), effectiveAt: z.coerce.date().optional() }), req.body);
  if (body.type === 'overtime' && (!body.hours || !body.effectiveAt)) throw badRequest('Overtime requests need the date worked and the number of hours');
  const employee = await ownEmployee(req.auth!.userId);
  await assertHRFeature('requests');
  const request = await HRRequest.create({ ...body, employeeId: employee._id, branchId: employee.branchId, requestedBy: req.auth!.userId });
  await audit(req, { action: 'hr.request_submitted', entity: 'HRRequest', entityId: request._id, details: { type: body.type } });
  res.status(201).json({ data: request });
});

router.get('/hr/requests', requirePermission('hr.manage'), async (_req, res) => {
  await assertHRFeature('requests');
  const rows = await HRRequest.find({}).sort({ createdAt: -1 }).limit(500).lean();
  const employees = await Employee.find({ _id: { $in: rows.map((r) => r.employeeId) } }, { name: 1, employeeNo: 1 }).lean();
  const map = new Map(employees.map((e) => [String(e._id), e]));
  res.json({ data: rows.map((r) => ({ ...r, employee: map.get(String(r.employeeId)) })) });
});

router.post('/hr/requests/:id/decide', requirePermission('hr.manage'), async (req, res) => {
  const body = parse(z.object({ approve: z.boolean(), note: z.string().trim().max(300).optional(), amountCents: positiveCents.optional() }), req.body);
  const request = await HRRequest.findOne({ _id: idParam(req.params.id), status: 'pending' });
  if (!request) throw unprocessable('This HR request has already been decided', 'ALREADY_DECIDED');
  if (String(request.requestedBy) === String(req.auth!.userId)) throw forbidden('A requester cannot decide their own HR request');
  if (body.approve && request.type === 'overtime' && body.amountCents === undefined) throw badRequest('Enter the approved overtime pay amount so it can be included in payroll');
  if (request.type === 'overtime' && body.amountCents !== undefined) request.amountCents = body.amountCents;
  request.status = body.approve ? 'approved' : 'rejected'; request.decidedBy = req.auth!.userId; request.decidedAt = new Date(); request.decisionNote = body.note; await request.save();
  await audit(req, { action: body.approve ? 'hr.request_approved' : 'hr.request_rejected', entity: 'HRRequest', entityId: request._id });
  res.json({ data: request });
});

// ---------- payroll ----------
router.get('/hr/analytics', requirePermission('hr.manage'), async (req, res) => {
  const q = parse(z.object({ period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(), format: z.enum(['json', 'csv']).default('json') }), req.query);
  const period = q.period ?? new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 7);
  const [employees, terminated, attendanceRows, leaveRows, runs, expiring, openApplicants, hiredApplicants, overdueAssets] = await Promise.all([
    Employee.find({ status: 'active' }, { _id: 1, branchId: 1, department: 1, startDate: 1 }).lean(),
    Employee.countDocuments({ status: 'terminated', endDate: { $gte: monthBounds(period).start, $lt: monthBounds(period).end } }),
    Employee.find({ userId: { $ne: null } }, { employeeNo: 1, name: 1, userId: 1 }).lean(),
    LeaveRequest.find({ status: 'approved', from: { $lt: monthBounds(period).end }, to: { $gte: monthBounds(period).start } }).lean(),
    PayrollRun.find({ period, status: { $in: ['approved', 'paid'] } }, { totals: 1, lines: 1, branchId: 1 }).lean(),
    Employee.find({ status: 'active', contractEndDate: { $gte: new Date(), $lte: new Date(Date.now() + 45 * 86400_000) } }, { employeeNo: 1, name: 1, department: 1, contractEndDate: 1, confirmationDate: 1 }).sort({ contractEndDate: 1 }).lean(),
    Applicant.countDocuments({ stage: { $in: ['applied', 'screening', 'interview', 'offer'] } }),
    Applicant.countDocuments({ stage: 'hired', updatedAt: { $gte: monthBounds(period).start, $lt: monthBounds(period).end } }),
    EmployeeAsset.countDocuments({ condition: { $in: ['damaged', 'lost'] }, returnedAt: null }),
  ]);
  const { start, end } = monthBounds(period);
  const attendance = await attendanceSummary(attendanceRows.map((e) => e.userId!), start, end);
  const byDepartment = new Map<string, number>();
  for (const e of employees) byDepartment.set(e.department || 'Unassigned', (byDepartment.get(e.department || 'Unassigned') ?? 0) + 1);
  const leaveDaysTaken = leaveRows.reduce((sum, l) => sum + l.days, 0);
  const totals = runs.reduce((acc: any, run) => {
    for (const key of ['grossCents', 'netCents', 'payeCents', 'nssfCents', 'nssfEmployerCents', 'shifCents', 'ahlCents', 'ahlEmployerCents', 'employerCostCents']) acc[key] = (acc[key] ?? 0) + (run.totals?.[key as keyof typeof run.totals] ?? 0);
    return acc;
  }, {});
  const data = {
    period, workforce: employees.length, turnover: terminated,
    byDepartment: [...byDepartment].map(([department, headcount]) => ({ department, headcount })).sort((a, b) => b.headcount - a.headcount),
    attendance: { tracked: attendance.size, daysPresent: [...attendance.values()].reduce((s, a) => s + a.days, 0), hoursWorked: [...attendance.values()].reduce((s, a) => s + a.hours, 0) },
    leaveDaysTaken, openApplicants, hires: hiredApplicants, payrollRuns: runs.length, payroll: req.auth!.permissions.has('payroll.manage') ? totals : undefined,
    contractReminders: expiring, assetsNeedingFollowUp: overdueAssets,
  };
  if (q.format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="hr-summary-${period}.csv"`);
    return res.send(toCsv([
      { Metric: 'Workforce', Value: data.workforce }, { Metric: 'Turnover', Value: data.turnover }, { Metric: 'Attendance hours', Value: data.attendance.hoursWorked },
      { Metric: 'Leave days taken', Value: data.leaveDaysTaken }, { Metric: 'Open applicants', Value: data.openApplicants }, { Metric: 'Hires', Value: data.hires },
      ...(data.payroll ? [{ Metric: 'Gross payroll (KES)', Value: (data.payroll.grossCents ?? 0) / 100 }, { Metric: 'Net payroll (KES)', Value: (data.payroll.netCents ?? 0) / 100 }, { Metric: 'Employer payroll cost (KES)', Value: (data.payroll.employerCostCents ?? 0) / 100 }] : []),
    ]));
  }
  res.json({ data });
});

const ruleSetSchema = z.object({
  name: z.string().trim().min(3).max(120),
  nssf: z.object({ rateBp: z.number().int().min(0).max(10_000), lowerLimitCents: money, upperLimitCents: positiveCents }),
  shif: z.object({ rateBp: z.number().int().min(0).max(10_000), minimumCents: money }),
  ahl: z.object({ employeeBp: z.number().int().min(0).max(10_000), employerBp: z.number().int().min(0).max(10_000) }),
  paye: z.object({ bands: z.array(z.object({ uptoCents: money.nullable(), rateBp: z.number().int().min(0).max(10_000) })).min(1).max(10), personalReliefCents: money, pensionLimitCents: money, insuranceReliefBp: z.number().int().min(0).max(10_000).optional(), insuranceReliefMaxCents: money.optional() }),
  nitaCents: money,
}).superRefine((r, ctx) => {
  if (r.nssf.upperLimitCents < r.nssf.lowerLimitCents) ctx.addIssue({ code: 'custom', path: ['nssf', 'upperLimitCents'], message: 'Upper limit must be at least the lower limit' });
  let last = 0;
  r.paye.bands.forEach((band, i) => {
    if (band.uptoCents !== null && band.uptoCents <= last) ctx.addIssue({ code: 'custom', path: ['paye', 'bands', i, 'uptoCents'], message: 'Tax bands must increase' });
    if (band.uptoCents !== null) last = band.uptoCents;
    if (i < r.paye.bands.length - 1 && band.uptoCents === null) ctx.addIssue({ code: 'custom', path: ['paye', 'bands', i], message: 'Only the final tax band may be unlimited' });
  });
  if (r.paye.bands.at(-1)?.uptoCents !== null) ctx.addIssue({ code: 'custom', path: ['paye', 'bands'], message: 'The final tax band must be unlimited' });
});

async function rulesFor(period: string): Promise<KenyaRules> {
  const custom = await PayrollRuleSet.findOne({ status: 'active', effectiveFrom: { $lte: period }, $or: [{ effectiveTo: null }, { effectiveTo: { $gte: period } }] }).sort({ effectiveFrom: -1 }).lean();
  return (custom?.rules as KenyaRules | undefined) ?? defaultRulesForPeriod(period);
}

router.get('/hr/payroll/rules', requirePermission('payroll.manage'), async (req, res) => {
  const q = parse(z.object({ period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional() }), req.query);
  res.json({ data: await PayrollRuleSet.find({}).sort({ effectiveFrom: -1 }).lean(), current: await rulesFor(q.period ?? new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 7)), defaults: [KENYA_2025, defaultRulesForPeriod('2026-02')] });
});

router.post('/hr/payroll/rules', requirePermission('payroll.manage'), async (req, res) => {
  const body = parse(z.object({ effectiveFrom: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/), effectiveTo: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).nullable().optional(), rules: ruleSetSchema, sourceNote: z.string().trim().max(500).min(8) }), req.body);
  if (body.effectiveTo && body.effectiveTo < body.effectiveFrom) throw badRequest('The end period must not be before the start period');
  const row = await PayrollRuleSet.create({ ...body, rules: body.rules, name: body.rules.name, createdBy: req.auth!.userId, status: 'draft' });
  await audit(req, { action: 'hr.payroll_rules_drafted', entity: 'PayrollRuleSet', entityId: row._id, details: { effectiveFrom: row.effectiveFrom, sourceNote: row.sourceNote } });
  res.status(201).json({ data: row });
});

router.post('/hr/payroll/rules/:id/activate', requirePermission('payroll.approve'), async (req, res) => {
  const row = await PayrollRuleSet.findById(idParam(req.params.id));
  if (!row || row.status !== 'draft') throw unprocessable('Only a draft rule set can be activated', 'NOT_DRAFT');
  if (String(row.createdBy) === String(req.auth!.userId) && !canSelfApprove(req)) throw forbidden('Another person must approve statutory rule changes');
  const overlap = await PayrollRuleSet.findOne({ _id: { $ne: row._id }, status: 'active', effectiveFrom: { $lte: row.effectiveTo ?? '9999-12' }, $or: [{ effectiveTo: null }, { effectiveTo: { $gte: row.effectiveFrom } }] }).lean();
  if (overlap) throw unprocessable('This effective period overlaps another active statutory rule set. End that set first.', 'RULE_PERIOD_OVERLAP');
  row.status = 'active'; row.approvedBy = req.auth!.userId; row.approvedAt = new Date();
  await row.save();
  await audit(req, { action: 'hr.payroll_rules_activated', entity: 'PayrollRuleSet', entityId: row._id, details: { effectiveFrom: row.effectiveFrom, approvedBy: req.auth!.userId } });
  res.json({ data: row });
});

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
  const rules = await rulesFor(body.period);
  const lines = await buildLines(employees, body.period, body.inputs as Record<string, LineInput>, rules);
  const { start, end } = monthBounds(body.period);
  for (const line of lines) line.payslipNumber = await nextDocumentNumber('payslip', 'PSL', new Date(), req.tenant?.settings?.timezone ?? 'Africa/Nairobi');
  const run = await PayrollRun.create({ number: await nextDocumentNumber('payroll', 'PAY', new Date(), req.tenant?.settings?.timezone ?? 'Africa/Nairobi'), period: body.period, periodStart: start, periodEnd: new Date(end.getTime() - 1), branchId: body.branchId, lines, totals: runTotals(lines), rules: rules.name || RULES_NAME, rulesSnapshot: rules, preparedBy: req.auth!.userId, notes: body.notes });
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
  const [fresh] = await buildLines([e], run.period, { [String(e._id)]: merged }, (run.rulesSnapshot as KenyaRules) ?? defaultRulesForPeriod(run.period));
  line.set({ ...fresh, payslipNumber: line.payslipNumber });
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
  const rules = (run.rulesSnapshot as KenyaRules) ?? await rulesFor(run.period);
  const lines = await buildLines(await employeesFor(run.branchId), run.period, inputs, rules);
  const existingNumbers = new Map(run.lines.map((line) => [String(line.employeeId), line.payslipNumber]));
  for (const line of lines) line.payslipNumber = existingNumbers.get(String(line.employeeId)) ?? await nextDocumentNumber('payslip', 'PSL', new Date(), req.tenant?.settings?.timezone ?? 'Africa/Nairobi');
  run.set({ lines, totals: runTotals(lines), rules: rules.name || RULES_NAME, rulesSnapshot: rules });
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
      let loanLeft = line.loanRecoveryCents ?? 0;
      for (const loan of await EmployeeLoan.find({ employeeId: line.employeeId, status: 'paid' }).sort({ createdAt: 1 })) {
        if (loanLeft <= 0) break;
        const take = Math.min(loanLeft, loan.installmentCents, loan.principalCents - loan.repaidCents);
        loan.repaidCents += take;
        if (loan.repaidCents >= loan.principalCents) loan.status = 'settled';
        await loan.save();
        loanLeft -= take;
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
        let loanLeft = line.loanRecoveryCents ?? 0;
        for (const loan of await EmployeeLoan.find({ employeeId: line.employeeId, repaidCents: { $gt: 0 } }).sort({ createdAt: -1 })) {
          if (loanLeft <= 0) break;
          const back = Math.min(loanLeft, loan.repaidCents);
          loan.repaidCents -= back;
          loan.status = 'paid';
          await loan.save();
          loanLeft -= back;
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
    'Tax charged': c(l.payeBeforeReliefCents), 'Personal relief': c(l.personalReliefCents), 'Insurance relief': c(l.insuranceReliefCents), PAYE: c(l.payeCents),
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
    ...(l.deductions ?? []).map((d: any) => row(d.name, d.amountCents)), ...(l.advanceRecoveryCents ? [row('Salary advance recovery', l.advanceRecoveryCents)] : []), ...(l.loanRecoveryCents ? [row('Loan recovery', l.loanRecoveryCents)] : [])].join('');
  return `<section class="slip"><header><div><h1>${esc(t.name)}</h1><div class="muted">${esc(t.contact?.address ?? '')}${t.settings?.taxPin ? ` · PIN ${esc(t.settings.taxPin)}` : ''}</div></div><div class="r"><h2>Payslip</h2><div>${esc(l.payslipNumber ?? run.number)}</div><div class="muted">${esc(run.period)}</div></div></header>
  <table class="who"><tr><td>Name</td><td>${esc(l.name)}</td><td>Employee No</td><td>${esc(l.employeeNo)}</td></tr><tr><td>Job title</td><td>${esc(l.jobTitle ?? '')}</td><td>KRA PIN</td><td>${esc(l.kraPin ?? '')}</td></tr><tr><td>NSSF No</td><td>${esc(l.nssfNo ?? '')}</td><td>SHIF No</td><td>${esc(l.shifNo ?? '')}</td></tr></table>
  <div class="cols"><table><thead><tr><th colspan="2">Earnings</th></tr></thead>${earnings}</table><table><thead><tr><th colspan="2">Deductions</th></tr></thead>${deductions}</table></div>
  <table class="tax">${row('Taxable pay', l.taxablePayCents)}${row('Tax charged', l.payeBeforeReliefCents)}${row('Personal relief', l.personalReliefCents)}${row('Insurance relief', l.insuranceReliefCents ?? 0)}</table>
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

router.get('/hr/me/payslips/:id', signedIn('employee payslip access'), async (req, res) => {
  const employee = await ownEmployee(req.auth!.userId);
  const run = await PayrollRun.findOne({ _id: idParam(req.params.id), status: { $in: ['approved', 'paid'] }, 'lines.employeeId': employee._id });
  if (!run) throw notFound('Approved payslip');
  const line = run.lines.find((l) => String(l.employeeId) === String(employee._id));
  if (!line) throw notFound('Payslip');
  const t = await runAsPlatform(() => Tenant.findById(req.tenant!._id).lean());
  res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><title>Payslip ${esc(run.period)}</title><style>@page{size:A5;margin:10mm}body{font:12px/1.4 system-ui,Segoe UI,Roboto,sans-serif;color:#111;margin:0}.slip{padding:6mm;max-width:148mm;margin:0 auto}header{display:flex;justify-content:space-between;border-bottom:2px solid #0f766e;margin-bottom:8px}h1{font-size:16px;margin:0;color:#0f766e}h2{font-size:14px;margin:0}.r{text-align:right}.muted{color:#555;font-size:11px}table{width:100%;border-collapse:collapse;margin:6px 0}td,th{padding:3px 4px;border-bottom:1px solid #eee;text-align:left}.n{text-align:right;font-variant-numeric:tabular-nums}.cols{display:flex;gap:10px}.cols table{flex:1}.who td:nth-child(odd){color:#555;width:18%}.net{font-size:16px;font-weight:700;display:flex;justify-content:space-between;border-top:2px solid #111;padding-top:6px;margin-top:6px}</style></head><body>${payslipHtml(t, run, line)}<script>window.onload=()=>window.print()</script></body></html>`);
});

export const hrRoutes = router;
