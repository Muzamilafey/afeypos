/**
 * Tenant-scoped uploads (product images, attachments). Files are stored under UPLOAD_DIR/<tenantId>/,
 * named with random ids, type-checked by magic bytes, and only served to authenticated users of the
 * same tenant. Cloud deployments with several app servers should point UPLOAD_DIR at shared storage.
 */
import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { parse } from '../../http/validate.js';
import { requireAnyPermission, signedIn } from '../../http/auth.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { audit } from '../../lib/audit.js';
import { Applicant, Employee, EmployeeDocument, TrainingAssignment } from '../../models/index.js';
import { assertBranchAccess } from '../../http/auth.js';
import { forbidden } from '../../lib/errors.js';

const TYPES: { ext: string; mime: string; magic: number[] }[] = [
  { ext: 'png', mime: 'image/png', magic: [0x89, 0x50, 0x4e, 0x47] },
  { ext: 'jpg', mime: 'image/jpeg', magic: [0xff, 0xd8, 0xff] },
  { ext: 'webp', mime: 'image/webp', magic: [0x52, 0x49, 0x46, 0x46] },
  { ext: 'pdf', mime: 'application/pdf', magic: [0x25, 0x50, 0x44, 0x46] },
];
const MAX_BYTES = 3 * 1024 * 1024;

const tenantDir = (tenantId: string) => path.resolve(env().UPLOAD_DIR, tenantId);

export const FILE_ID_RE = /^[a-f0-9]{32}\.(png|jpg|webp|pdf)$/;

/** Absolute path of a tenant file, or null when the id is invalid or the file is missing. */
export function tenantFilePath(tenantId: string, id: string): string | null {
  if (!FILE_ID_RE.test(id)) return null;
  const file = path.join(tenantDir(tenantId), id);
  return fs.existsSync(file) ? file : null;
}

export const mimeFor = (id: string) => TYPES.find((t) => id.endsWith(t.ext))?.mime ?? 'application/octet-stream';

const router = Router();

router.post('/files', requireAnyPermission('products.manage', 'hr.manage', 'suppliers.manage', 'expenses.manage', 'settings.manage'), async (req, res) => {
  const body = parse(z.object({ base64: z.string().min(8).max(Math.ceil((MAX_BYTES * 4) / 3) + 8), purpose: z.enum(['product_image', 'attachment', 'simulated_receipt_qr']).default('product_image') }), req.body);
  if (body.purpose === 'simulated_receipt_qr' && (!req.auth!.permissions.has('settings.manage') || !req.auth!.roles.some((r) => r === 'tenant_owner' || r === 'business_admin'))) {
    throw forbidden('Only owners and business administrators can upload a simulator receipt QR');
  }
  const data = Buffer.from(body.base64, 'base64');
  if (data.length > MAX_BYTES) throw badRequest('File is larger than 3 MB');
  const type = TYPES.find((t) => t.magic.every((b, i) => data[i] === b));
  if (!type) throw badRequest('Only PNG, JPEG, WEBP images and PDF files are allowed');
  if (body.purpose === 'simulated_receipt_qr' && type.ext !== 'png') throw badRequest('Simulator receipt QR images must be PNG');
  const id = `${crypto.randomBytes(16).toString('hex')}.${type.ext}`;
  const dir = tenantDir(String(req.tenant!._id));
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(path.join(dir, id), data, { flag: 'wx' });
  await audit(req, { action: 'file.uploaded', details: { id, bytes: data.length, purpose: body.purpose } });
  res.status(201).json({ data: { id, url: `/api/v1/files/${id}`, mime: type.mime, bytes: data.length } });
});

router.get('/files/:id', signedIn('product photos, logos and attachments of this business'), async (req, res) => {
  const id = String(req.params.id);
  if (!/^[a-f0-9]{32}\.(png|jpg|webp|pdf)$/.test(id)) throw notFound('File');
  const file = path.join(tenantDir(String(req.tenant!._id)), id);
  if (!fs.existsSync(file)) throw notFound('File');
  const [employeeDocument, applicant, training, employeePhoto] = await Promise.all([
    EmployeeDocument.findOne({ fileId: id }).lean(), Applicant.findOne({ cvFileId: id }).lean(), TrainingAssignment.findOne({ certificateFileId: id }).lean(), Employee.findOne({ photoFileId: id }, { _id: 1, userId: 1, branchId: 1 }).lean(),
  ]);
  const docEmployeeId = employeeDocument?.employeeId ?? training?.employeeId ?? employeePhoto?._id;
  if (docEmployeeId) {
    const employee = employeePhoto && String(employeePhoto._id) === String(docEmployeeId) ? employeePhoto : await Employee.findById(docEmployeeId, { _id: 1, userId: 1, branchId: 1 }).lean();
    if (employee) {
      const self = String(employee.userId ?? '') === String(req.auth!.userId);
      const manager = req.auth!.permissions.has('hr.manage') || req.auth!.roles.some((r) => r === 'tenant_owner' || r === 'business_admin');
      const ownerAdmin = req.auth!.roles.some((r) => r === 'tenant_owner' || r === 'business_admin');
      if (employeeDocument?.restricted && !ownerAdmin) throw forbidden('Only owners and business administrators may access this restricted HR document');
      if (!self && !manager) throw forbidden('You do not have access to this employee document');
      assertBranchAccess(req, employee.branchId);
      await audit(req, { action: employeeDocument?.restricted ? 'hr.restricted_document_downloaded' : 'hr.employee_document_downloaded', entity: employeeDocument ? 'EmployeeDocument' : 'Employee', entityId: employeeDocument?._id ?? employee._id, details: { fileId: id } });
    }
  }
  if (applicant) {
    if (!req.auth!.permissions.has('hr.manage')) throw forbidden('Recruitment access is required to open a candidate CV');
    await audit(req, { action: 'hr.applicant_cv_accessed', entity: 'Applicant', entityId: applicant._id, details: { fileId: id } });
  }
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.type(TYPES.find((t) => id.endsWith(t.ext))!.mime).sendFile(file);
});

export const fileRoutes = router;
