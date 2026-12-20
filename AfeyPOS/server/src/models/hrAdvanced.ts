import { Schema } from 'mongoose';
import { ObjectId, tenantModel } from './common.js';

/** Loan ledger with an immutable repayment schedule snapshot. Amounts are integer cents. */
const employeeLoanSchema = new Schema({
  employeeId: { type: ObjectId, required: true },
  number: { type: String, required: true },
  principalCents: { type: Number, required: true, min: 1 },
  installmentCents: { type: Number, required: true, min: 1 },
  repaidCents: { type: Number, default: 0 },
  reason: { type: String, required: true },
  payMethod: { type: String, enum: ['mpesa', 'cash', 'bank'], default: 'cash' },
  status: { type: String, enum: ['requested', 'approved', 'paid', 'settled', 'rejected'], default: 'requested' },
  requestedBy: ObjectId, approvedBy: ObjectId, approvedAt: Date, paidAt: Date,
  payoutId: ObjectId,
}, { timestamps: true });
employeeLoanSchema.index({ tenantId: 1, number: 1 }, { unique: true });
employeeLoanSchema.index({ tenantId: 1, employeeId: 1, status: 1 });
export const EmployeeLoan = tenantModel('EmployeeLoan', employeeLoanSchema);

const applicantSchema = new Schema({
  name: { type: String, required: true }, email: String, phone: String, vacancyId: ObjectId,
  stage: { type: String, enum: ['applied', 'screening', 'interview', 'offer', 'hired', 'rejected'], default: 'applied' },
  cvFileId: String, notes: String, rating: { type: Number, min: 1, max: 5 }, interviewAt: Date,
  offerCents: Number, convertedEmployeeId: ObjectId, createdBy: ObjectId,
}, { timestamps: true });
applicantSchema.index({ tenantId: 1, email: 1, vacancyId: 1 });
export const Applicant = tenantModel('Applicant', applicantSchema);

const vacancySchema = new Schema({
  title: { type: String, required: true }, department: String, branchId: ObjectId, description: String,
  requirements: { type: [String], default: [] }, status: { type: String, enum: ['open', 'closed'], default: 'open' },
  closesAt: Date, createdBy: ObjectId,
}, { timestamps: true });
vacancySchema.index({ tenantId: 1, status: 1, createdAt: -1 });
export const Vacancy = tenantModel('Vacancy', vacancySchema, { branchScope: [{ path: 'branchId', kind: 'branch' }] });

const performanceReviewSchema = new Schema({
  employeeId: { type: ObjectId, required: true }, reviewerId: { type: ObjectId, required: true },
  periodStart: { type: Date, required: true }, periodEnd: { type: Date, required: true },
  targets: { type: [{ title: String, measure: String, target: String, result: String, rating: Number, _id: false }], default: [] },
  feedback: String, recommendation: { type: String, enum: ['none', 'development', 'promotion', 'disciplinary_review'], default: 'none' },
  status: { type: String, enum: ['draft', 'submitted', 'acknowledged'], default: 'draft' }, acknowledgedAt: Date,
}, { timestamps: true });
performanceReviewSchema.index({ tenantId: 1, employeeId: 1, periodStart: -1 });
export const PerformanceReview = tenantModel('PerformanceReview', performanceReviewSchema);

const employeeAssetSchema = new Schema({
  employeeId: { type: ObjectId, required: true }, name: { type: String, required: true }, category: { type: String, required: true },
  serialNumber: String, condition: { type: String, enum: ['new', 'good', 'fair', 'damaged', 'lost'], default: 'good' },
  assignedAt: { type: Date, default: () => new Date() }, returnedAt: Date, branchId: ObjectId,
  acknowledgement: { type: Boolean, default: false }, notes: String, assignedBy: ObjectId,
}, { timestamps: true });
employeeAssetSchema.index({ tenantId: 1, employeeId: 1, returnedAt: 1 });
employeeAssetSchema.index({ tenantId: 1, serialNumber: 1 }, { unique: true, partialFilterExpression: { serialNumber: { $type: 'string' } } });
export const EmployeeAsset = tenantModel('EmployeeAsset', employeeAssetSchema, { branchScope: [{ path: 'branchId', kind: 'branch' }] });

const trainingCourseSchema = new Schema({
  title: { type: String, required: true }, provider: String, description: String, dueAt: Date, certificateRequired: { type: Boolean, default: false }, status: { type: String, enum: ['active', 'archived'], default: 'active' },
}, { timestamps: true });
trainingCourseSchema.index({ tenantId: 1, status: 1 });
export const TrainingCourse = tenantModel('TrainingCourse', trainingCourseSchema);

const trainingAssignmentSchema = new Schema({
  employeeId: { type: ObjectId, required: true }, courseId: { type: ObjectId, required: true }, assignedBy: ObjectId,
  status: { type: String, enum: ['assigned', 'in_progress', 'completed', 'waived'], default: 'assigned' }, dueAt: Date,
  completedAt: Date, certificateFileId: String, notes: String,
}, { timestamps: true });
trainingAssignmentSchema.index({ tenantId: 1, employeeId: 1, courseId: 1 }, { unique: true });
export const TrainingAssignment = tenantModel('TrainingAssignment', trainingAssignmentSchema);

const hrModuleSettingSchema = new Schema({ key: { type: String, required: true }, enabled: { type: Boolean, default: true } }, { timestamps: true });
hrModuleSettingSchema.index({ tenantId: 1, key: 1 }, { unique: true });
export const HRModuleSetting = tenantModel('HRModuleSetting', hrModuleSettingSchema);

const employeeDocumentSchema = new Schema({
  employeeId: { type: ObjectId, required: true }, category: { type: String, enum: ['contract', 'identification', 'certificate', 'disciplinary', 'termination', 'other'], required: true },
  title: { type: String, required: true }, fileId: { type: String, required: true }, expiresAt: Date, restricted: { type: Boolean, default: false },
  uploadedBy: ObjectId, notes: String,
}, { timestamps: true });
employeeDocumentSchema.index({ tenantId: 1, employeeId: 1, category: 1, createdAt: -1 });
employeeDocumentSchema.index({ tenantId: 1, expiresAt: 1 });
export const EmployeeDocument = tenantModel('EmployeeDocument', employeeDocumentSchema);

const announcementSchema = new Schema({ title: { type: String, required: true }, body: { type: String, required: true }, branchIds: { type: [ObjectId], default: [] }, publishAt: Date, expiresAt: Date, published: { type: Boolean, default: false }, createdBy: ObjectId }, { timestamps: true });
announcementSchema.index({ tenantId: 1, published: 1, publishAt: -1 });
export const HRAnnouncement = tenantModel('HRAnnouncement', announcementSchema);

const hrRequestSchema = new Schema({ employeeId: { type: ObjectId, required: true }, type: { type: String, enum: ['permission', 'expense', 'reimbursement', 'helpdesk', 'welfare', 'field_duty', 'overtime', 'other'], required: true }, title: { type: String, required: true }, details: String, amountCents: Number, hours: Number, effectiveAt: Date, status: { type: String, enum: ['pending', 'approved', 'rejected', 'paid', 'closed'], default: 'pending' }, requestedBy: ObjectId, decidedBy: ObjectId, decidedAt: Date, decisionNote: String, branchId: ObjectId }, { timestamps: true });
hrRequestSchema.index({ tenantId: 1, employeeId: 1, createdAt: -1 });
hrRequestSchema.index({ tenantId: 1, status: 1, type: 1 });
export const HRRequest = tenantModel('HRRequest', hrRequestSchema, { branchScope: [{ path: 'branchId', kind: 'branch' }] });

/** Effective-dated payroll rules. A submitted set is immutable and requires a second person to activate. */
const payrollRuleSetSchema = new Schema({
  name: { type: String, required: true }, effectiveFrom: { type: String, required: true }, effectiveTo: String,
  rules: { type: Schema.Types.Mixed, required: true }, sourceNote: String,
  status: { type: String, enum: ['draft', 'active', 'archived'], default: 'draft' },
  createdBy: ObjectId, approvedBy: ObjectId, approvedAt: Date,
}, { timestamps: true });
payrollRuleSetSchema.index({ tenantId:  1, effectiveFrom: 1 }, { unique: true });
export const PayrollRuleSet = tenantModel('PayrollRuleSet', payrollRuleSetSchema);

/** Raw terminal messages are retained for reconciliation; only normalized AttendanceRecord drives reports. */
const rawAttendanceEventSchema = new Schema({
  deviceId: { type: ObjectId, required: true }, externalId: { type: String, required: true },
  branchId: ObjectId,
  employeeCode: { type: String, required: true }, kind: { type: String, enum: ['clock_in', 'clock_out'] },
  at: { type: Date, required: true }, method: String, raw: Schema.Types.Mixed,
  status: { type: String, enum: ['pending', 'matched', 'ignored'], default: 'pending' },
  userId: ObjectId, attendanceId: ObjectId, error: String,
}, { timestamps: true });
rawAttendanceEventSchema.index({ tenantId: 1, deviceId: 1, externalId: 1 }, { unique: true });
rawAttendanceEventSchema.index({ tenantId: 1, status: 1, at: -1 });
export const RawAttendanceEvent = tenantModel('RawAttendanceEvent', rawAttendanceEventSchema, { branchScope: [{ path: 'branchId', kind: 'branch' }] });
