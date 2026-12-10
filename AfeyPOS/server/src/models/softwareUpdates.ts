import { Schema } from 'mongoose';
import { ObjectId, tenantModel } from './common.js';

export const UPDATE_CHANNELS = ['commit', 'stable', 'beta'] as const;
export const UPDATE_STAGES = [
  'preparing', 'compatibility', 'backup', 'download', 'verify', 'dependencies', 'migrations', 'activate', 'restart', 'health', 'completed', 'rollback',
] as const;

const updatePreferencesSchema = new Schema({
  scope: { type: String, default: 'software-updates', immutable: true },
  channel: { type: String, enum: UPDATE_CHANNELS, default: 'commit' },
  commitUpdatesDefaulted: { type: Boolean, default: false },
  automatic: { type: Boolean, default: false },
  maintenanceStart: { type: String, default: '03:00' },
  scheduledAt: Date,
  activeRunId: String,
  remindUntil: Date,
  lastCheckedAt: Date,
  lastSuccessfulAt: Date,
  latest: Schema.Types.Mixed,
}, { timestamps: true });
updatePreferencesSchema.index({ tenantId: 1, scope: 1 }, { unique: true });
export const SoftwareUpdatePreferences = tenantModel('SoftwareUpdatePreferences', updatePreferencesSchema);

const updateRunSchema = new Schema({
  runId: { type: String, required: true },
  previousVersion: { type: String, required: true },
  newVersion: { type: String, required: true },
  tag: { type: String, required: true },
  commit: { type: String, required: true },
  channel: { type: String, enum: UPDATE_CHANNELS, required: true },
  initiatedBy: ObjectId,
  initiatorName: String,
  status: { type: String, enum: ['scheduled', 'queued', 'running', 'succeeded', 'failed', 'rolled_back', 'rollback_failed'], default: 'queued' },
  stage: { type: String, enum: UPDATE_STAGES, default: 'preparing' },
  /** Null means the current step has no honest percentage estimate. */
  percent: { type: Number, min: 0, max: 100, default: null },
  downloadedBytes: Number,
  totalBytes: Number,
  message: String,
  startedAt: Date,
  completedAt: Date,
  backupLocation: String,
  migrationStatus: { type: String, enum: ['not_started', 'none', 'completed', 'failed'], default: 'not_started' },
  rollbackStatus: { type: String, enum: ['not_needed', 'not_started', 'succeeded', 'failed'], default: 'not_needed' },
  error: String,
  logTail: { type: [String], default: [] },
}, { timestamps: true });
updateRunSchema.index({ tenantId: 1, runId: 1 }, { unique: true });
updateRunSchema.index({ tenantId: 1, createdAt: -1 });
updateRunSchema.index({ tenantId: 1, status: 1, createdAt: -1 });
export const SoftwareUpdateRun = tenantModel('SoftwareUpdateRun', updateRunSchema);

export type SoftwareUpdateRunDoc = InstanceType<typeof SoftwareUpdateRun>;
