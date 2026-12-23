import { Schema } from 'mongoose';
import { ObjectId, tenantModel } from './common.js';

const moneyItem = { name: { type: String, required: true }, amountCents: { type: Number, required: true }, _id: false };

/** A person on the payroll. Staff who use the till are linked to their user account (attendance, card). */
const employeeSchema = new Schema(
  {
    userId: ObjectId,
    employeeNo: { type: String, required: true },
    name: { type: String, required: true, trim: true },
    idNumber: String,
    passportNumber: String,
    kraPin: String,
    nssfNo: String,
    shifNo: String,
    phone: String,
    email: String,
    dateOfBirth: Date,
    gender: { type: String, enum: ['female', 'male', 'other', null], default: null },
    address: String,
    photoFileId: String,
    branchId: ObjectId,
    managerId: ObjectId,
    department: String,
    jobTitle: String,
    employmentType: { type: String, enum: ['permanent', 'contract', 'casual', 'temporary', 'intern'], default: 'permanent' },
    /** monthly: rateCents is the monthly basic salary; daily / hourly: the rate per day or hour worked. */
    payType: { type: String, enum: ['monthly', 'daily', 'hourly'], default: 'monthly' },
    rateCents: { type: Number, required: true, min: 0 },
    allowances: { type: [{ ...moneyItem, taxable: { type: Boolean, default: true } }], default: [] },
    /** Recurring deductions after tax (SACCO, welfare, loan repayments...). */
    deductions: { type: [moneyItem], default: [] },
    /** Extra pension contributions (deductible with NSSF up to the KRA limit). */
    pensionCents: { type: Number, default: 0 },
    payMethod: { type: String, enum: ['mpesa', 'bank', 'cash'], default: 'mpesa' },
    mpesaPhone: String,
    bank: { name: String, branch: String, accountNo: String },
    startDate: { type: Date, default: () => new Date() },
    confirmationDate: Date,
    contractEndDate: Date,
    endDate: Date,
    status: { type: String, enum: ['active', 'suspended', 'terminated'], default: 'active' },
    annualLeaveDays: { type: Number, default: 21 },
    /** Leave days carried in when the employee was added to Afey POS. */
    leaveOpeningDays: { type: Number, default: 0 },
    emergencyContact: { name: String, relationship: String, phone: String },
    nextOfKin: { name: String, relationship: String, phone: String, address: String },
    insurancePremiumCents: { type: Number, default: 0 },
    notes: String,
  },
  { timestamps: true },
);
employeeSchema.index({ tenantId: 1, employeeNo: 1 }, { unique: true });
employeeSchema.index({ tenantId: 1, userId: 1 }, { unique: true, partialFilterExpression: { userId: { $type: 'objectId' } } });
export const Employee = tenantModel('Employee', employeeSchema, { branchScope: [{ path: 'branchId', kind: 'branch' }] });

/** Append-only dated record of changes to an employee's role, reporting line, pay or status. */
const employeeHistorySchema = new Schema(
  {
    employeeId: { type: ObjectId, required: true },
    effectiveAt: { type: Date, required: true },
    changedBy: { type: ObjectId, required: true },
    category: { type: String, enum: ['organization', 'employment', 'pay', 'status'], required: true },
    changes: { type: [{ field: { type: String, required: true }, before: Schema.Types.Mixed, after: Schema.Types.Mixed, _id: false }], default: [] },
    fromBranchId: ObjectId,
    toBranchId: ObjectId,
  },
  { timestamps: true },
);
employeeHistorySchema.index({ tenantId: 1, employeeId: 1, effectiveAt: -1 });
export const EmployeeHistory = tenantModel('EmployeeHistory', employeeHistorySchema, { branchScope: [{ path: 'fromBranchId', kind: 'branch' }, { path: 'toBranchId', kind: 'branch' }] });

const shiftDaySchema = new Schema(
  {
    dayOfWeek: { type: Number, required: true, min: 0, max: 6 },
    working: { type: Boolean, required: true },
    startTime: String,
    endTime: String,
    breakMinutes: { type: Number, default: 0, min: 0, max: 600 },
  },
  { _id: false },
);

/** Reusable weekly pattern; times are local wall-clock times in the branch timezone (Africa/Nairobi). */
const shiftTemplateSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    description: String,
    branchId: ObjectId,
    department: String,
    days: { type: [shiftDaySchema], required: true },
    status: { type: String, enum: ['active', 'archived'], default: 'active' },
    createdBy: ObjectId,
    updatedBy: ObjectId,
  },
  { timestamps: true },
);
shiftTemplateSchema.index({ tenantId: 1, branchId: 1, name: 1 });
export const ShiftTemplate = tenantModel('ShiftTemplate', shiftTemplateSchema, { branchScope: [{ path: 'branchId', kind: 'branch' }] });

/** Effective-dated assignment of a weekly pattern to one employee. */
const employeeScheduleSchema = new Schema(
  {
    employeeId: { type: ObjectId, required: true },
    templateId: { type: ObjectId, required: true },
    branchId: ObjectId,
    effectiveFrom: { type: Date, required: true },
    effectiveTo: Date,
    /** Snapshot ensures an edited template cannot rewrite an employee's past roster. */
    templateSnapshot: { name: String, department: String, days: { type: [shiftDaySchema], default: [] } },
    notes: String,
    assignedBy: ObjectId,
  },
  { timestamps: true },
);
employeeScheduleSchema.index({ tenantId: 1, employeeId: 1, effectiveFrom: 1 }, { unique: true });
export const EmployeeSchedule = tenantModel('EmployeeSchedule', employeeScheduleSchema, { branchScope: [{ path: 'branchId', kind: 'branch' }] });

/** Append-only request to add a missing punch or void an incorrect source punch. */
const attendanceCorrectionSchema = new Schema(
  {
    employeeId: { type: ObjectId, required: true },
    userId: { type: ObjectId, required: true },
    branchId: ObjectId,
    action: { type: String, enum: ['add', 'void'], required: true },
    targetEventId: ObjectId,
    kind: { type: String, enum: ['clock_in', 'clock_out'] },
    at: Date,
    method: { type: String, enum: ['admin', 'mobile'], default: 'admin' },
    latitude: Number,
    longitude: Number,
    reason: { type: String, required: true },
    status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
    requestedBy: { type: ObjectId, required: true },
    decidedBy: ObjectId,
    decidedAt: Date,
    decisionNote: String,
  },
  { timestamps: true },
);
attendanceCorrectionSchema.index({ tenantId: 1, employeeId: 1, createdAt: -1 });
attendanceCorrectionSchema.index({ tenantId: 1, userId: 1, status: 1, at: 1 });
export const AttendanceCorrection = tenantModel('AttendanceCorrection', attendanceCorrectionSchema, { branchScope: [{ path: 'branchId', kind: 'branch' }] });

const leaveSchema = new Schema(
  {
    employeeId: { type: ObjectId, required: true },
    type: { type: String, enum: ['annual', 'sick', 'maternity', 'paternity', 'compassionate', 'unpaid'], required: true },
    from: { type: Date, required: true },
    to: { type: Date, required: true },
    days: { type: Number, required: true },
    reason: String,
    status: { type: String, enum: ['pending', 'approved', 'rejected', 'cancelled'], default: 'pending' },
    requestedBy: ObjectId,
    decidedBy: ObjectId,
    decidedAt: Date,
    decisionNote: String,
  },
  { timestamps: true },
);
leaveSchema.index({ tenantId: 1, employeeId: 1, from: -1 });
export const LeaveRequest = tenantModel('LeaveRequest', leaveSchema);

const advanceSchema = new Schema(
  {
    number: { type: String, required: true },
    employeeId: { type: ObjectId, required: true },
    amountCents: { type: Number, required: true, min: 1 },
    /** Recovered from each payroll until settled. */
    installmentCents: { type: Number, required: true, min: 1 },
    recoveredCents: { type: Number, default: 0 },
    reason: String,
    status: { type: String, enum: ['requested', 'approved', 'paid', 'settled', 'rejected'], default: 'requested' },
    payMethod: { type: String, enum: ['mpesa', 'cash', 'bank'], default: 'cash' },
    payoutId: ObjectId,
    requestedBy: ObjectId,
    approvedBy: ObjectId,
    paidAt: Date,
  },
  { timestamps: true },
);
advanceSchema.index({ tenantId: 1, number: 1 }, { unique: true });
export const SalaryAdvance = tenantModel('SalaryAdvance', advanceSchema);

const payslipSchema = new Schema(
  {
    payslipNumber: String,
    employeeId: { type: ObjectId, required: true },
    employeeNo: String,
    name: String,
    kraPin: String,
    nssfNo: String,
    shifNo: String,
    idNumber: String,
    jobTitle: String,
    payType: String,
    daysWorked: Number,
    hoursWorked: Number,
    basicCents: Number,
    allowances: { type: [{ ...moneyItem, taxable: Boolean }], default: [] },
    overtimeCents: { type: Number, default: 0 },
    /** Unpaid leave and absences (daily/hourly staff are simply paid for time worked). */
    unpaidLeaveDays: { type: Number, default: 0 },
    unpaidLeaveCents: { type: Number, default: 0 },
    grossCents: Number,
    nssfCents: Number,
    nssfEmployerCents: Number,
    shifCents: Number,
    ahlCents: Number,
    ahlEmployerCents: Number,
    nitaCents: Number,
    pensionCents: Number,
    taxablePayCents: Number,
    payeBeforeReliefCents: Number,
    personalReliefCents: Number,
    insuranceReliefCents: Number,
    payeCents: Number,
    deductions: { type: [moneyItem], default: [] },
    advanceRecoveryCents: { type: Number, default: 0 },
    loanRecoveryCents: { type: Number, default: 0 },
    netCents: Number,
    employerCostCents: Number,
    payMethod: String,
    mpesaPhone: String,
    bankAccount: String,
    payoutId: ObjectId,
    paid: { type: Boolean, default: false },
    /** What was entered for this month (days, hours, overtime, one-off items), kept for recalculation. */
    input: { type: Schema.Types.Mixed, default: {} },
  },
  { _id: true },
);

const payrollRunSchema = new Schema(
  {
    number: { type: String, required: true },
    /** YYYY-MM */
    period: { type: String, required: true },
    periodStart: Date,
    periodEnd: Date,
    branchId: ObjectId,
    status: { type: String, enum: ['draft', 'approved', 'paid', 'cancelled'], default: 'draft' },
    rules: String,
    rulesSnapshot: Schema.Types.Mixed,
    lines: { type: [payslipSchema], default: [] },
    totals: {
      grossCents: Number, netCents: Number, payeCents: Number, nssfCents: Number, nssfEmployerCents: Number, shifCents: Number,
      ahlCents: Number, ahlEmployerCents: Number, nitaCents: Number, deductionsCents: Number, advanceRecoveryCents: Number, loanRecoveryCents: Number, employerCostCents: Number, employees: Number,
    },
    preparedBy: ObjectId,
    approvedBy: ObjectId,
    approvedAt: Date,
    paidAt: Date,
    notes: String,
  },
  { timestamps: true },
);
payrollRunSchema.index({ tenantId: 1, number: 1 }, { unique: true });
payrollRunSchema.index({ tenantId: 1, period: 1 });
export const PayrollRun = tenantModel('PayrollRun', payrollRunSchema, { branchScope: [{ path: 'branchId', kind: 'branch' }] });
