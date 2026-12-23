import { Schema, model } from 'mongoose';
import { ObjectId, tenantModel } from './common.js';

const counterSchema = new Schema({ key: { type: String, required: true }, seq: { type: Number, default: 0 }, generation: { type: Number, default: 0 }, resetAt: Date });
counterSchema.index({ tenantId: 1, key: 1 }, { unique: true });
export const Counter = tenantModel('Counter', counterSchema);

const auditSchema = new Schema(
  {
    action: { type: String, required: true },
    entity: String,
    entityId: String,
    actor: { kind: { type: String, enum: ['user', 'system', 'device', 'sync'] }, id: ObjectId, name: String },
    supervisorId: ObjectId,
    ip: String,
    details: Schema.Types.Mixed,
    at: { type: Date, default: () => new Date() },
    /** Tamper evidence: numbered per server (origin) and signed with the server key, so an edited or deleted entry shows up. */
    origin: String,
    seq: Number,
    sig: String,
  },
  { timestamps: false },
);
auditSchema.index({ tenantId: 1, at: -1 });
auditSchema.index({ tenantId: 1, origin: 1, seq: 1 });
auditSchema.index({ tenantId: 1, entity: 1, entityId: 1 });
export const AuditLog = tenantModel('AuditLog', auditSchema);

const idempotencySchema = new Schema(
  {
    key: { type: String, required: true },
    scope: { type: String, required: true },
    requestHash: String,
    status: { type: String, enum: ['in_progress', 'completed'], default: 'in_progress' },
    responseStatus: Number,
    responseBody: Schema.Types.Mixed,
    createdAt: { type: Date, default: () => new Date() },
  },
  { timestamps: false },
);
idempotencySchema.index({ tenantId: 1, scope: 1, key: 1 }, { unique: true });
idempotencySchema.index({ createdAt: 1 }, { expireAfterSeconds: 7 * 24 * 3600 });
export const IdempotencyRecord = tenantModel('IdempotencyRecord', idempotencySchema);

/** Durable background job queue (MongoDB-backed). tenantId is optional (platform jobs). */
const jobSchema = new Schema(
  {
    tenantId: { type: ObjectId, index: true },
    type: { type: String, required: true },
    payload: Schema.Types.Mixed,
      status: { type: String, enum: ['queued', 'running', 'completed', 'failed', 'dead', 'paused'], default: 'queued' },
    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 5 },
    runAt: { type: Date, default: () => new Date() },
    lockedUntil: Date,
    lastError: String,
    dedupeKey: String,
    completedAt: Date,
  },
  { timestamps: true },
);
jobSchema.index({ status: 1, runAt: 1 });
jobSchema.index({ dedupeKey: 1 }, { unique: true, partialFilterExpression: { dedupeKey: { $type: 'string' } } });
jobSchema.index({ completedAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600, partialFilterExpression: { status: 'completed' } });
export const Job = model('Job', jobSchema);

const notificationTemplateSchema = new Schema(
  {
    key: { type: String, required: true }, channel: { type: String, enum: ['sms', 'email', 'whatsapp'], required: true },
    subject: String, body: { type: String, default: '' }, templateName: String, language: String,
    parameterKeys: { type: [String], default: [] },
  },
  { timestamps: true },
);
notificationTemplateSchema.index({ tenantId: 1, key: 1, channel: 1 }, { unique: true });
export const NotificationTemplate = tenantModel('NotificationTemplate', notificationTemplateSchema);

/** tenantId optional: platform notifications (e.g. owner password reset before tenant context) also log here. */
const notificationLogSchema = new Schema(
  {
    tenantId: { type: ObjectId, index: true },
      channel: { type: String, enum: ['sms', 'email', 'whatsapp'], required: true },
    to: { type: String, required: true },
    templateKey: String,
    subject: String,
    body: String,
      templateName: String,
      language: String,
      parameters: { type: [String], default: undefined },
    status: { type: String, enum: ['queued', 'sent', 'failed', 'skipped'], default: 'queued' },
    provider: String,
    providerMessageId: String,
    error: String,
    attempts: { type: Number, default: 0 },
    dedupeKey: String,
    ref: { type: { type: String }, id: ObjectId },
    cc: { type: [String], default: undefined },
    /** Business document attached as PDF (rebuilt when sending). */
    attachment: { kind: String, id: ObjectId },
    sentAt: Date,
  },
  { timestamps: true },
);
notificationLogSchema.index({ dedupeKey: 1 }, { unique: true, partialFilterExpression: { dedupeKey: { $type: 'string' } } });
notificationLogSchema.index({ tenantId: 1, createdAt: -1 });
export const NotificationLog = model('NotificationLog', notificationLogSchema);

const hardwareDeviceSchema = new Schema(
  {
    kind: { type: String, enum: ['receipt_printer', 'label_printer', 'a4_printer', 'cash_drawer', 'customer_display', 'scale', 'barcode_scanner', 'rfid_reader', 'fingerprint_reader'], required: true },
    name: { type: String, required: true },
    branchId: ObjectId,
    tillId: ObjectId,
    connection: { type: String, enum: ['network', 'usb', 'serial', 'bluetooth', 'bridge', 'browser', 'keyboard_wedge'], required: true },
    settings: { type: Schema.Types.Mixed, default: {} },
    status: { lastCheckAt: Date, ok: Boolean, message: String },
    /** Hardware Compatibility Centre: which catalogue entry this is, and the exact unit. */
    catalogId: String,
    manufacturer: String,
    model: String,
    lastSuccessAt: Date,
    lastError: { at: Date, message: String },
    active: { type: Boolean, default: true },
  },
  { timestamps: true },
);
export const HardwareDevice = tenantModel('HardwareDevice', hardwareDeviceSchema);

/** Saved, business-scoped label layouts used by the label designer and print queue. */
const labelTemplateSchema = new Schema({
  name: { type: String, required: true, trim: true, maxlength: 60 },
  category: { type: String, enum: ['sticky', 'promo', 'wholesale'], default: 'sticky' },
  widthMm: { type: Number, required: true, min: 20, max: 200 },
  heightMm: { type: Number, required: true, min: 10, max: 200 },
  mediaType: { type: String, enum: ['thermal_roll', 'thermal_gap', 'cardstock', 'sheet'], default: 'thermal_gap' },
  design: { type: String, enum: ['supermarket', 'medicine', 'clean'], default: 'supermarket' },
  color: { type: String, enum: ['red', 'blue', 'green', 'black', 'purple', 'yellow'], default: 'blue' },
  fields: { type: Schema.Types.Mixed, default: { name: true, description: false, price: true, wasPrice: false, barcode: true, sku: true, unit: true, caseQty: false, batchExpiry: false } },
  headline: { type: String, maxlength: 80, default: 'SPECIAL OFFER · SAVE 20%' },
  sheetOrientation: { type: String, enum: ['portrait', 'landscape'], default: 'portrait' },
  sheetPositions: { type: [{ x: { type: Number, min: 0, max: 297 }, y: { type: Number, min: 0, max: 297 }, _id: false }], default: [] },
  createdBy: ObjectId,
  updatedBy: ObjectId,
}, { timestamps: true });
labelTemplateSchema.index({ tenantId: 1, name: 1 }, { unique: true });
labelTemplateSchema.index({ tenantId: 1, updatedAt: -1 });
export const LabelTemplate = tenantModel('LabelTemplate', labelTemplateSchema);

/** Print history stores the exact submitted snapshot so an operator can identify and repeat a batch. */
const labelPrintJobSchema = new Schema({
  name: { type: String, maxlength: 100, default: 'Label batch' },
  templateName: { type: String, maxlength: 60 },
  category: { type: String, enum: ['sticky', 'promo', 'wholesale'], default: 'sticky' },
  status: { type: String, enum: ['sent', 'dialog_opened', 'failed'], required: true },
  printer: { type: String, maxlength: 120 },
  language: { type: String, enum: ['zpl', 'tspl', 'browser'] },
  labelCount: { type: Number, required: true, min: 0, max: 10000 },
  productCount: { type: Number, required: true, min: 0, max: 1000 },
  items: { type: [{ name: String, unit: String, price: String, barcode: String, copies: Number, batchNo: String, expiry: String, _id: false }], default: [] },
  userId: ObjectId,
  error: { type: String, maxlength: 500 },
  createdAt: { type: Date, default: () => new Date() },
}, { timestamps: false });
labelPrintJobSchema.index({ tenantId: 1, createdAt: -1 });
export const LabelPrintJob = tenantModel('LabelPrintJob', labelPrintJobSchema);

const biometricDeviceSchema = new Schema(
  {
    name: { type: String, required: true },
    vendor: { type: String, enum: ['zkteco', 'hikvision', 'secugen', 'simulator', 'other'], required: true },
    model: String,
    serialNumber: String,
    ipAddress: String,
    port: Number,
    branchId: ObjectId,
    tillId: ObjectId,
    /** HMAC key shared with the local device bridge (encrypted at rest). */
    keyEnc: { type: String, required: true },
    lastSeenAt: Date,
    lastSyncAt: Date,
    lastError: String,
    active: { type: Boolean, default: true },
  },
  { timestamps: true },
);
export const BiometricDevice = tenantModel('BiometricDevice', biometricDeviceSchema);

const biometricTemplateSchema = new Schema(
  {
    userId: { type: ObjectId, required: true },
    finger: { type: String, default: 'right_index' },
    vendor: String,
    format: String,
    /** Vendor template (not an image), AES-256-GCM encrypted with the user id as AAD. */
    templateEnc: { type: String, required: true },
    enrolledBy: ObjectId,
    deviceId: ObjectId,
    retainUntil: Date,
  },
  { timestamps: true },
);
biometricTemplateSchema.index({ tenantId: 1, userId: 1, finger: 1 }, { unique: true });
export const BiometricTemplate = tenantModel('BiometricTemplate', biometricTemplateSchema);

const biometricChallengeSchema = new Schema(
  {
    nonce: { type: String, required: true },
    /** 1:1 verification: the user who claims to be at the reader. Empty for 1:N identification. */
    userId: ObjectId,
    /** 1:N identification: the users whose templates were handed to the reader. */
    candidates: { type: [ObjectId], default: undefined },
    purpose: { type: String, enum: ['login', 'override', 'attendance'], required: true },
    deviceId: { type: ObjectId, required: true },
    expiresAt: { type: Date, required: true },
    usedAt: Date,
    result: String,
  },
  { timestamps: true },
);
biometricChallengeSchema.index({ tenantId: 1, nonce: 1 }, { unique: true });
export const BiometricChallenge = tenantModel('BiometricChallenge', biometricChallengeSchema);

const attendanceSchema = new Schema(
  {
    userId: { type: ObjectId, required: true },
    kind: { type: String, enum: ['clock_in', 'clock_out'], required: true },
    method: { type: String, enum: ['fingerprint', 'card', 'pin', 'password', 'mobile', 'admin', 'rfid', 'qr'] },
    deviceId: ObjectId,
    branchId: ObjectId,
    source: { type: String, enum: ['signin', 'terminal', 'device', 'mobile', 'admin'] },
    latitude: Number,
    longitude: Number,
    correctionId: ObjectId,
    at: { type: Date, default: () => new Date() },
  },
  { timestamps: false },
);
attendanceSchema.index({ tenantId: 1, userId: 1, at: -1 });
export const AttendanceRecord = tenantModel('AttendanceRecord', attendanceSchema);

// ---------------- branch <-> head office sync bookkeeping (not business data, not synced) ----------------

/** Branch server: replication cursor per direction and collection ("up:sales", "down:products"). */
const syncCursorSchema = new Schema(
  { key: { type: String, required: true, unique: true }, t: { type: Date, default: () => new Date(0) }, id: { type: ObjectId, default: null }, updatedAt: Date },
  { timestamps: false },
);
export const SyncCursor = model('SyncCursor', syncCursorSchema);

/** Records that could not be applied (ownership, unique-index clashes...) for an administrator to review. */
const syncConflictSchema = new Schema(
  {
    side: { type: String, enum: ['hq', 'branch'], required: true },
    branchCode: String,
    collectionName: { type: String, required: true },
    docId: ObjectId,
    reason: { type: String, required: true },
    resolved: { type: Boolean, default: false },
    at: { type: Date, default: () => new Date() },
  },
  { timestamps: false },
);
syncConflictSchema.index({ resolved: 1, at: -1 });
export const SyncConflict = model('SyncConflict', syncConflictSchema);

/** Head office: deletions of replicated records, so branches delete them too. */
const syncTombstoneSchema = new Schema(
  { collectionName: { type: String, required: true }, docId: { type: ObjectId, required: true }, at: { type: Date, default: () => new Date() } },
  { timestamps: false },
);
syncTombstoneSchema.index({ at: 1, _id: 1 });
export const SyncTombstone = model('SyncTombstone', syncTombstoneSchema);

const backupRecordSchema = new Schema(
  {
    tenantId: ObjectId,
    scope: { type: String, enum: ['full', 'tenant'], required: true },
    file: String,
    sizeBytes: Number,
    documents: Number,
    sha256: String,
    status: { type: String, enum: ['running', 'completed', 'failed'], default: 'running' },
    error: String,
    trigger: { type: String, enum: ['manual', 'scheduled'], default: 'manual' },
    startedAt: { type: Date, default: () => new Date() },
    completedAt: Date,
  },
  { timestamps: false },
);
export const BackupRecord = model('BackupRecord', backupRecordSchema);

/**
 * AI business assistant settings (one per business). The provider API key is encrypted and never returned.
 * Ordinary POS work never depends on it.
 */
const assistantConfigSchema = new Schema(
  {
    enabled: { type: Boolean, default: false },
    provider: { type: String, enum: ['anthropic', 'openai', 'gemini'], default: 'anthropic' },
    model: String,
    keyEnc: { type: String, select: false },
    /** Questions per user per day, and per business per day. */
    userDailyLimit: { type: Number, default: 50 },
    dailyLimit: { type: Number, default: 500 },
    updatedBy: ObjectId,
  },
  { timestamps: true },
);
export const AssistantConfig = tenantModel('AssistantConfig', assistantConfigSchema);

/** One question to the assistant: who asked, which tools it used, tokens, and the outcome. */
const assistantRequestSchema = new Schema(
  {
    userId: { type: ObjectId, required: true },
    question: String,
    answer: String,
    mode: { type: String, enum: ['ai', 'builtin'] },
    provider: String,
    model: String,
    tools: { type: [{ name: String, ok: Boolean, error: String, _id: false }], default: [] },
    inputTokens: Number,
    outputTokens: Number,
    ok: Boolean,
    error: String,
    at: { type: Date, default: () => new Date() },
  },
  { timestamps: false },
);
assistantRequestSchema.index({ tenantId: 1, at: -1 });
assistantRequestSchema.index({ tenantId: 1, userId: 1, at: -1 });
export const AssistantRequest = tenantModel('AssistantRequest', assistantRequestSchema);
