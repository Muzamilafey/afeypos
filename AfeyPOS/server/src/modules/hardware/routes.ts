import { Router } from 'express';
import net from 'node:net';
import { z } from 'zod';
import { BiometricDevice, HardwareDevice, LabelPrintJob, LabelTemplate, PaymentTerminal, Sale, SalesDocument, Till, Tenant, WeighingScale } from '../../models/index.js';
import { COMPAT_STATUS, CONNECTION_LABELS, HARDWARE_CATALOG, HARDWARE_CATEGORIES, detectBarcode } from '@afeypos/shared';
import { idParam, objectId, parse } from '../../http/validate.js';
import { requireModule, requirePermission } from '../../http/auth.js';
import { AppError, badRequest, notFound } from '../../lib/errors.js';
import { listLocalPrinters, printToLocalPrinter, serverHasPrinters } from './localPrinter.js';
import { audit } from '../../lib/audit.js';
import { runAsPlatform } from '../../lib/context.js';
import { env } from '../../config/env.js';
import { receiptContext, renderCashierWorkEscPos, renderCashierWorkHtml, renderReceiptEscPos, renderReceiptHtml, renderReceiptText, testSlipEscPos } from './receipt.js';
import { EscPosBuilder } from './escpos.js';

const router = Router();

const labelTemplateSchema = z.object({
  name: z.string().trim().min(1).max(60),
  category: z.enum(['sticky', 'promo', 'wholesale']).default('sticky'),
  widthMm: z.number().int().min(20).max(200), heightMm: z.number().int().min(10).max(200),
  mediaType: z.enum(['thermal_roll', 'thermal_gap', 'cardstock', 'sheet']).default('thermal_gap'),
  design: z.enum(['supermarket', 'medicine', 'clean']).default('supermarket'),
  color: z.enum(['red', 'blue', 'green', 'black', 'purple', 'yellow']).default('blue'),
  fields: z.object({ name: z.boolean(), description: z.boolean(), price: z.boolean(), wasPrice: z.boolean(), barcode: z.boolean(), sku: z.boolean(), unit: z.boolean(), caseQty: z.boolean(), batchExpiry: z.boolean() }).default({ name: true, description: false, price: true, wasPrice: false, barcode: true, sku: true, unit: true, caseQty: false, batchExpiry: false }),
  headline: z.string().trim().max(80).default('SPECIAL OFFER · SAVE 20%'),
  sheetOrientation: z.enum(['portrait', 'landscape']).default('portrait'),
  sheetPositions: z.array(z.object({ x: z.number().min(0).max(297), y: z.number().min(0).max(297) })).max(40).default([]),
});

const printJobSchema = z.object({
  name: z.string().trim().max(100).default('Label batch'), templateName: z.string().max(60).optional(),
  category: z.enum(['sticky', 'promo', 'wholesale']).default('sticky'),
  status: z.enum(['sent', 'dialog_opened', 'failed']), printer: z.string().max(120).optional(),
  language: z.enum(['zpl', 'tspl', 'browser']).optional(), labelCount: z.number().int().min(0).max(10000),
  items: z.array(z.object({ name: z.string().max(60), unit: z.string().max(40).optional(), price: z.string().max(20), barcode: z.string().max(40), copies: z.number().int().min(1).max(500), batchNo: z.string().max(40).optional(), expiry: z.string().max(10).optional() })).max(500),
  error: z.string().max(500).optional(),
});

const KINDS = ['receipt_printer', 'label_printer', 'a4_printer', 'cash_drawer', 'customer_display', 'scale', 'barcode_scanner', 'rfid_reader', 'fingerprint_reader'] as const;

const deviceSchema = z.object({
  kind: z.enum(KINDS),
  name: z.string().trim().min(2).max(80),
  branchId: objectId.optional(),
  tillId: objectId.optional(),
  connection: z.enum(['network', 'usb', 'serial', 'bluetooth', 'bridge', 'browser', 'keyboard_wedge']),
  settings: z.object({
    host: z.string().max(255).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    width: z.number().int().min(24).max(64).optional(),
    bridgeUrl: z.string().url().optional(),
    printerName: z.string().max(120).optional(),
    serialPort: z.string().max(60).optional(),
    baudRate: z.number().int().optional(),
    openDrawerOnCash: z.boolean().optional(),
    labelLanguage: z.enum(['zpl', 'tspl', 'browser']).optional(),
  }).passthrough().default({}),
  active: z.boolean().default(true),
  catalogId: z.string().max(60).refine((id) => HARDWARE_CATALOG.some((e) => e.id === id), 'Unknown device type').optional(),
  manufacturer: z.string().trim().max(80).optional(),
  model: z.string().trim().max(80).optional(),
});

/** Records a test outcome: last success, or last error (never claims success that was not seen). */
async function recordTest(d: InstanceType<typeof HardwareDevice>, ok: boolean, message: string) {
  const now = new Date();
  d.status = { lastCheckAt: now, ok, message } as any;
  if (ok) d.lastSuccessAt = now;
  else d.lastError = { at: now, message } as any;
  await d.save();
}

/** Sends raw bytes to a network (port 9100 / JetDirect) printer from the server. LAN/local installations only. */
export function sendRaw(host: string, port: number, data: Buffer, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`Printer ${host}:${port} did not respond`));
    }, timeoutMs);
    sock.on('connect', () => sock.end(data));
    sock.on('close', () => {
      clearTimeout(timer);
      resolve();
    });
    sock.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

function assertNetworkPrintingAllowed(host: string) {
  // The online HQ server must not connect to hosts on its own network on users' behalf (SSRF); print via the browser or the till's bridge.
  if (env().DEPLOYMENT_MODE === 'hq') throw new AppError(400, 'USE_BRIDGE', 'The head-office server prints through the browser or the Afey device bridge on the till PC');
  if (!/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.|localhost$)/.test(host)) throw badRequest('Network printers must be on the local network');
}

router.get('/hardware/devices', requirePermission('hardware.manage'), async (_req, res) => {
  res.json({ data: await HardwareDevice.find({}).sort({ kind: 1, name: 1 }).lean() });
});

router.post('/hardware/devices', requirePermission('hardware.manage'), async (req, res) => {
  const body = parse(deviceSchema, req.body);
  const d = await HardwareDevice.create(body);
  await audit(req, { action: 'hardware.device_added', entity: 'HardwareDevice', entityId: d._id, details: { kind: d.kind } });
  res.status(201).json({ data: d });
});

router.patch('/hardware/devices/:id', requirePermission('hardware.manage'), async (req, res) => {
  const body = parse(deviceSchema.partial(), req.body);
  const d = await HardwareDevice.findOneAndUpdate({ _id: idParam(req.params.id) }, { $set: body }, { new: true });
  if (!d) throw notFound('Device');
  res.json({ data: d });
});

router.delete('/hardware/devices/:id', requirePermission('hardware.manage'), async (req, res) => {
  await HardwareDevice.deleteOne({ _id: idParam(req.params.id) });
  res.json({ ok: true });
});

/** Connection test: TCP reachability + test page for network printers; other connections are tested from the browser/bridge. */
router.post('/hardware/devices/:id/test', requirePermission('hardware.manage'), async (req, res) => {
  const d = await HardwareDevice.findById(idParam(req.params.id));
  if (!d) throw notFound('Device');
  let ok = false;
  let message: string;
  if (d.connection === 'network' && d.settings?.host) {
    try {
      assertNetworkPrintingAllowed(d.settings.host);
      const page = new EscPosBuilder(d.settings.width ?? 42).align('center').bold(true).line('Afey POS test page').bold(false).line(new Date().toISOString()).feed(3).cut().build();
      await sendRaw(d.settings.host, d.settings.port ?? 9100, d.kind === 'receipt_printer' ? page : Buffer.alloc(0));
      ok = true;
      message = 'Printer reachable; test page sent';
    } catch (e: any) {
      message = e.message;
    }
  } else {
    // Not tested from here: the till runs the test (bridge print, scan, browser print) and reports the result.
    return void res.json({ data: { ok: false, needsClientTest: true, message: `${d.connection} devices are tested from the till they are attached to` } });
  }
  await recordTest(d, ok, message);
  res.json({ data: { ok, message } });
});

/** The result of a test run at the till (a scan received, a bridge print done, a print window answered). */
router.post('/hardware/devices/:id/test-result', requirePermission('hardware.manage'), async (req, res) => {
  const body = parse(z.object({ ok: z.boolean(), message: z.string().trim().min(1).max(300), method: z.enum(['scan', 'bridge', 'browser', 'manual']) }), req.body);
  const d = await HardwareDevice.findById(idParam(req.params.id));
  if (!d) throw notFound('Device');
  await recordTest(d, body.ok, `${body.message} (${body.method} test)`);
  await audit(req, { action: 'hardware.device_tested', entity: 'HardwareDevice', entityId: d._id, details: { ok: body.ok, method: body.method, message: body.message } });
  res.json({ data: d });
});

router.get('/hardware/catalog', requirePermission('hardware.manage'), (_req, res) => {
  res.json({ data: { categories: HARDWARE_CATEGORIES, statuses: COMPAT_STATUS, connections: CONNECTION_LABELS, entries: HARDWARE_CATALOG } });
});

/**
 * One list of every device the business set up (printers, scanners, drawers, displays, scales, card terminals,
 * fingerprint readers) with its branch, till, last good contact and last error.
 */
router.get('/hardware/health', requirePermission('hardware.manage'), async (_req, res) => {
  const [devices, scales, terminals, readers] = await Promise.all([
    HardwareDevice.find({ active: { $ne: false } }).lean(),
    WeighingScale.find({ active: true }).lean(),
    PaymentTerminal.find({ removedAt: { $exists: false } }, { name: 1, provider: 1, branchId: 1, tillIds: 1, status: 1, health: 1, device: 1, mode: 1 }).lean(),
    BiometricDevice.find({}, { name: 1, vendor: 1, model: 1, branchId: 1, lastSeenAt: 1, active: 1 }).lean(),
  ]);
  const rows = [
    ...devices.map((d) => ({ id: d._id, source: 'device', kind: d.kind, name: d.name, model: [d.manufacturer, d.model].filter(Boolean).join(' ') || null, connection: d.connection, branchId: d.branchId ?? null, tillIds: d.tillId ? [d.tillId] : [],
      state: d.status?.lastCheckAt ? (d.status.ok ? 'ok' : 'error') : 'untested', lastSuccessAt: d.lastSuccessAt ?? (d.status?.ok ? d.status.lastCheckAt : null), lastError: d.lastError?.message ? d.lastError : (d.status && d.status.ok === false ? { at: d.status.lastCheckAt, message: d.status.message } : null), catalogId: d.catalogId ?? null })),
    ...scales.map((s) => ({ id: s._id, source: 'scale', kind: 'scale', name: s.name, model: [s.brand, s.model].filter(Boolean).join(' '), connection: s.adapter, branchId: s.branchId, tillIds: s.tillIds,
      state: s.status === 'verified' ? 'ok' : s.status === 'failed' ? 'error' : 'untested', lastSuccessAt: s.lastCheck?.ok ? s.lastCheck.at : s.plu?.confirmedAt ?? null, lastError: s.lastCheck && !s.lastCheck.ok ? { at: s.lastCheck.at, message: s.lastCheck.message } : null, simulated: s.simulated })),
    ...terminals.map((t) => ({ id: t._id, source: 'terminal', kind: 'card_terminal', name: t.name, model: t.device?.model ?? t.provider, connection: t.provider, branchId: t.branchId, tillIds: t.tillIds,
      state: t.health?.online === false ? 'error' : t.status === 'enabled' && t.health?.ready ? 'ok' : t.health?.lastCheckAt ? 'error' : 'untested', lastSuccessAt: t.health?.lastSuccessAt ?? null, lastError: t.health?.lastError?.message ? t.health.lastError : null, simulated: t.mode === 'sandbox' })),
    ...readers.map((b) => ({ id: b._id, source: 'fingerprint', kind: 'fingerprint_reader', name: b.name, model: [b.vendor, b.model].filter(Boolean).join(' '), connection: 'bridge', branchId: b.branchId ?? null, tillIds: [],
      state: b.lastSeenAt && Date.now() - new Date(b.lastSeenAt).getTime() < 7 * 86400_000 ? 'ok' : 'untested', lastSuccessAt: b.lastSeenAt ?? null, lastError: null, simulated: b.vendor === 'simulator' })),
  ];
  res.json({ data: rows, summary: { total: rows.length, ok: rows.filter((r) => r.state === 'ok').length, error: rows.filter((r) => r.state === 'error').length, untested: rows.filter((r) => r.state === 'untested').length } });
});

/** Receipt in text, HTML (browser printing) or ESC/POS (base64, for the bridge) formats. */
router.get('/sales/:id/receipt', requirePermission('sales.read'), async (req, res) => {
  const { format, width, drawer } = parse(z.object({ format: z.enum(['html', 'text', 'escpos']).default('html'), width: z.coerce.number().int().min(24).max(64).optional(), drawer: z.enum(['0', '1']).optional() }), req.query);
  const sale = await Sale.findById(idParam(req.params.id)).lean();
  if (!sale) throw notFound('Sale');
  const tenant = await runAsPlatform(() => Tenant.findById(req.tenant!._id).lean());
  const ctx = await receiptContext(tenant as any, sale);
  if (format === 'html') {
    res.type('html').send(renderReceiptHtml(tenant as any, sale as any, ctx));
  } else if (format === 'text') {
    res.type('text').send(renderReceiptText(tenant as any, sale as any, { ...ctx, width }));
  } else {
    // drawer=0: the till already opened the drawer when the sale completed.
    const openDrawer = drawer !== '0' && sale.payments.some((p) => p.method === 'cash');
    res.json({ data: { base64: renderReceiptEscPos(tenant as any, sale as any, { ...ctx, width, openDrawer }).toString('base64') } });
  }
});

/** Server-side printing to the till's network receipt printer (local installations). */
/** Prints a receipt from the server: to a printer installed on this computer, or to the till's network printer. */
router.post('/sales/:id/print', requirePermission('sales.read'), async (req, res) => {
  const body = parse(z.object({ tillId: objectId.optional(), reprint: z.boolean().default(false), localPrinter: z.string().trim().max(120).optional(), width: z.number().int().min(24).max(96).optional(), openDrawer: z.boolean().optional() }), req.body);
  const sale = await Sale.findById(idParam(req.params.id)).lean();
  if (!sale) throw notFound('Sale');
  const tenant = await runAsPlatform(() => Tenant.findById(req.tenant!._id).lean());
  const ctx = await receiptContext(tenant as any, sale);
  const cash = sale.payments.some((p) => p.method === 'cash');
  if (body.localPrinter) {
    const bytes = renderReceiptEscPos(tenant as any, sale as any, { ...ctx, reprint: body.reprint, width: body.width, openDrawer: !body.reprint && body.openDrawer !== false && cash });
    await printToLocalPrinter(body.localPrinter, bytes);
    if (body.reprint) await audit(req, { action: 'sale.receipt_reprinted', entity: 'Sale', entityId: sale._id });
    res.json({ ok: true, printer: body.localPrinter });
    return;
  }
  if (!body.tillId) throw badRequest('Choose the till, or a printer on this computer');
  const printer = await tillNetworkPrinter(body.tillId);
  const bytes = renderReceiptEscPos(tenant as any, sale as any, { ...ctx, reprint: body.reprint, width: printer.settings!.width ?? undefined, openDrawer: !body.reprint && body.openDrawer !== false && printer.settings!.openDrawerOnCash !== false && cash });
  await sendRaw(printer.settings.host, printer.settings.port ?? 9100, bytes);
  if (body.reprint) await audit(req, { action: 'sale.receipt_reprinted', entity: 'Sale', entityId: sale._id });
  res.json({ ok: true });
});

/** Work tickets for unpaid cashier-desk orders, using the same printer selected for this workstation or till. */
router.get('/cashier-orders/:id/print', requirePermission('sales.read'), async (req, res) => {
  const { format, width } = parse(z.object({ format: z.enum(['html', 'escpos']).default('html'), width: z.coerce.number().int().min(24).max(96).optional() }), req.query);
  const order = await SalesDocument.findOne({ _id: idParam(req.params.id), type: 'sales_order', cashierDesk: true }).lean();
  if (!order) throw notFound('Cashier order');
  const tenant = await runAsPlatform(() => Tenant.findById(req.tenant!._id).lean());
  if (format === 'html') {
    res.type('html').send(renderCashierWorkHtml(tenant as any, order as any));
    return;
  }
  res.json({ data: { base64: renderCashierWorkEscPos(tenant as any, order as any, width).toString('base64') } });
});

router.post('/cashier-orders/:id/print', requirePermission('sales.read'), async (req, res) => {
  const body = parse(z.object({ tillId: objectId.optional(), localPrinter: z.string().trim().max(120).optional(), width: z.number().int().min(24).max(96).optional() }), req.body);
  const order = await SalesDocument.findOne({ _id: idParam(req.params.id), type: 'sales_order', cashierDesk: true }).lean();
  if (!order) throw notFound('Cashier order');
  const tenant = await runAsPlatform(() => Tenant.findById(req.tenant!._id).lean());
  if (body.localPrinter) {
    await printToLocalPrinter(body.localPrinter, renderCashierWorkEscPos(tenant as any, order as any, body.width));
    await audit(req, { action: 'cashier_order.work_ticket_printed', entity: 'SalesDocument', entityId: order._id, details: { number: order.number, printer: body.localPrinter } });
    res.json({ ok: true, printer: body.localPrinter });
    return;
  }
  if (!body.tillId) throw badRequest('Choose the till, or a printer on this computer');
  const printer = await tillNetworkPrinter(body.tillId);
  await sendRaw(printer.settings!.host!, printer.settings!.port ?? 9100, renderCashierWorkEscPos(tenant as any, order as any, printer.settings!.width ?? body.width));
  await audit(req, { action: 'cashier_order.work_ticket_printed', entity: 'SalesDocument', entityId: order._id, details: { number: order.number, printer: printer.name } });
  res.json({ ok: true, printer: printer.name });
});

/** The till's network receipt printer (the cash drawer hangs off its DK port). */
async function tillNetworkPrinter(tillId: unknown) {
  const till = await Till.findById(tillId).lean();
  const printer = till?.receiptPrinterId ? await HardwareDevice.findById(till.receiptPrinterId).lean() : await HardwareDevice.findOne({ kind: 'receipt_printer', tillId, active: true }).lean();
  if (!printer || printer.connection !== 'network' || !printer.settings?.host) throw new AppError(409, 'NO_NETWORK_PRINTER', 'No network receipt printer is configured for this till; use browser printing');
  assertNetworkPrintingAllowed(printer.settings.host);
  return printer;
}

/**
 * Opens the cash drawer on the receipt printer's DK port: by itself when a cash sale completes (before the
 * receipt, which may wait for KRA), or on purpose from the till ("Open drawer", recorded with the reason).
 */
router.post('/hardware/drawer/open', requirePermission('sales.create'), async (req, res) => {
  const body = parse(z.object({ tillId: objectId.optional(), localPrinter: z.string().trim().max(120).optional(), saleId: objectId.optional(), reason: z.string().trim().max(200).optional() }), req.body ?? {});
  const kick = new EscPosBuilder(32).openDrawer(0).build();
  let where: string;
  if (body.localPrinter) {
    await printToLocalPrinter(body.localPrinter, kick);
    where = body.localPrinter;
  } else {
    if (!body.tillId) throw badRequest('Choose the till, or a printer on this computer');
    const printer = await tillNetworkPrinter(body.tillId);
    await sendRaw(printer.settings!.host!, printer.settings!.port ?? 9100, kick);
    where = printer.name;
  }
  // Opening the drawer without a sale is recorded, like on any cash register.
  if (!body.saleId) await audit(req, { action: 'till.drawer_opened', entity: 'Till', entityId: body.tillId, details: { printer: where, reason: body.reason ?? 'No sale' } });
  res.json({ ok: true, printer: where });
});

/** The device bridge opened the drawer on the till PC without a sale: recorded like the server's own opening. */
router.post('/hardware/drawer/opened', requirePermission('sales.create'), async (req, res) => {
  const body = parse(z.object({ tillId: objectId.optional(), reason: z.string().trim().max(200).optional() }), req.body ?? {});
  await audit(req, { action: 'till.drawer_opened', entity: 'Till', entityId: body.tillId, details: { printer: 'device bridge', reason: body.reason ?? 'No sale' } });
  res.json({ ok: true });
});

/** The printers installed on the computer Afey POS runs on, for a till to choose from. */
router.get('/hardware/printers/local', requirePermission('sales.create'), async (_req, res) => {
  if (!serverHasPrinters()) {
    res.json({ data: { available: false, reason: 'This is the online head-office server, which has no printers. Use the till’s network printer or the Afey device bridge.', printers: [] } });
    return;
  }
  const printers = await listLocalPrinters();
  res.json({ data: { available: true, ...(printers.length ? {} : { reason: 'No printer is installed on the Afey POS computer yet. Install the receipt printer in Windows (or CUPS), then look again.' }), printers } });
});

/** Prints a test slip so the cashier can see the chosen printer works, and the drawer opens. */
router.post('/hardware/printers/local/test', requirePermission('sales.create'), async (req, res) => {
  const body = parse(z.object({ printer: z.string().trim().min(1).max(120), width: z.number().int().min(24).max(96).optional(), openDrawer: z.boolean().default(false) }), req.body);
  const tenant = await runAsPlatform(() => Tenant.findById(req.tenant!._id).lean());
  await printToLocalPrinter(body.printer, testSlipEscPos(tenant?.name ?? 'Afey POS', body.printer, body.width ?? 32, body.openDrawer));
  await audit(req, { action: 'hardware.printer_tested', details: { printer: body.printer } });
  res.json({ ok: true });
});

const labelItems = z.array(z.object({
  name: z.string().max(60), price: z.string().max(20), unit: z.string().max(40).optional(),
  barcode: z.string().regex(/^[A-Za-z0-9-]{1,40}$/), copies: z.number().int().min(1).max(500).default(1),
})).min(1).max(500);

/** A valid retail GTIN prints as a real EAN-13 symbol; everything else as Code 128. Returns the printer command. */
function barcodeCommand(language: 'zpl' | 'tspl', raw: string, size: 'standard' | 'half' | 'compact' = 'standard'): string {
  const info = detectBarcode(raw);
  const ean13 = info.format === 'EAN-13' && info.checkDigitValid ? info.code : info.format === 'UPC-A' && info.checkDigitValid ? `0${info.code}` : info.format === 'UPC-E' && info.gtin13 ? info.gtin13 : null;
  const height = size === 'half' ? 40 : size === 'compact' ? 60 : 80;
  if (language === 'zpl') {
    const y = size === 'half' ? 58 : size === 'compact' ? 56 : ean13 ? 105 : 110;
    const x = size === 'compact' ? 5 : ean13 ? 30 : 20;
    // ^BE = EAN-13 (give 13 digits, the printer validates the check); ^BC = Code 128.
    // Use wider modules for fixed-width EAN-13; keep Code 128 narrow enough for variable-length stock codes.
    return ean13 ? `^FO${x},${y}^BY3^BEN,${height},Y,N^FD${ean13}^FS` : `^FO${x},${y}^BY2^BCN,${height},Y,N,N^FD${raw}^FS`;
  }
  // TSPL: "EAN13" takes the 12-digit body (it computes the check); "128" is Code 128.
  const y = size === 'half' ? 58 : size === 'compact' ? 56 : ean13 ? 95 : 100;
  const x = size === 'compact' ? 8 : ean13 ? 40 : 20;
  return ean13 ? `BARCODE ${x},${y - 5},"EAN13",${height},1,0,3,3,"${ean13.slice(0, 12)}"` : `BARCODE ${x},${y},"128",${height},1,0,2,2,"${raw}"`;
}

/** 50 x 30, half-height 50 x 15, or compact 30 x 20 mm labels in ZPL or TSPL. */
function labelPayload(language: 'zpl' | 'tspl', items: z.infer<typeof labelItems>, size: 'standard' | 'half' | 'compact' = 'standard') {
  const clean = (s: string) => s.replace(/[\^~"\\]/g, '');
  const half = size === 'half';
  const compact = size === 'compact';
  return items.map((i) =>
    language === 'zpl'
      ? compact
        ? `^XA^CI28^PW240^LL160^FO5,5^A0N,14,14^FD${clean(i.name).slice(0, 28)}^FS${i.unit ? `^FO5,22^A0N,10,10^FD${clean(i.unit).slice(0, 28)}^FS` : ''}^FO5,${i.unit ? 36 : 22}^A0N,18,18^FD${clean(i.price)}^FS${barcodeCommand('zpl', i.barcode, size)}^PQ${i.copies}^XZ`
        : half
        ? `^XA^CI28^PW400^LL120^FO20,5^A0N,16,16^FD${clean(i.name).slice(0, 42)}^FS${i.unit ? `^FO20,22^A0N,12,12^FD${clean(i.unit).slice(0, 42)}^FS` : ''}^FO20,${i.unit ? 35 : 23}^A0N,20,20^FD${clean(i.price)}^FS${barcodeCommand('zpl', i.barcode, size)}^PQ${i.copies}^XZ`
        : `^XA^CI28^PW400^LL240^FO20,15^A0N,26,26^FD${clean(i.name)}^FS${i.unit ? `^FO20,45^A0N,20,20^FD${clean(i.unit)}^FS` : ''}^FO20,${i.unit ? 68 : 50}^A0N,34,34^FD${clean(i.price)}^FS${barcodeCommand('zpl', i.barcode, size)}^PQ${i.copies}^XZ`
      : compact
        ? `SIZE 30 mm,20 mm\nGAP 2 mm,0\nCLS\nTEXT 5,5,"1",0,1,1,"${clean(i.name).slice(0, 28)}"\n${i.unit ? `TEXT 5,22,"1",0,1,1,"${clean(i.unit).slice(0, 28)}"\n` : ''}TEXT 5,${i.unit ? 37 : 22},"2",0,1,1,"${clean(i.price)}"\n${barcodeCommand('tspl', i.barcode, size)}\nPRINT ${i.copies}\n`
        : half
        ? `SIZE 50 mm,15 mm\nGAP 2 mm,0\nCLS\nTEXT 20,5,"1",0,1,1,"${clean(i.name).slice(0, 42)}"\n${i.unit ? `TEXT 20,20,"1",0,1,1,"${clean(i.unit).slice(0, 42)}"\n` : ''}TEXT 20,${i.unit ? 33 : 23},"2",0,1,1,"${clean(i.price)}"\n${barcodeCommand('tspl', i.barcode, size)}\nPRINT ${i.copies}\n`
        : `SIZE 50 mm,30 mm\nGAP 2 mm,0\nCLS\nTEXT 20,10,"3",0,1,1,"${clean(i.name)}"\n${i.unit ? `TEXT 20,38,"2",0,1,1,"${clean(i.unit)}"\n` : ''}TEXT 20,${i.unit ? 58 : 45},"4",0,1,1,"${clean(i.price)}"\n${barcodeCommand('tspl', i.barcode, size)}\nPRINT ${i.copies}\n`,
  ).join('\n');
}

/** Label data in ZPL or TSPL for label printers (browser labels are rendered client-side). */
router.post('/hardware/labels', requireModule('labels'), requirePermission('products.read'), async (req, res) => {
  const body = parse(z.object({ language: z.enum(['zpl', 'tspl']), size: z.enum(['standard', 'half', 'compact']).default('standard'), items: labelItems }), req.body);
  if (body.items.reduce((sum, item) => sum + item.copies, 0) > 10000) throw badRequest('A print batch can contain at most 10,000 labels');
  res.json({ data: { language: body.language, size: body.size, payload: labelPayload(body.language, body.items, body.size) } });
});

/** Prints labels from the server: to a printer installed on the Afey POS computer, or to a network label printer. */
router.post('/hardware/labels/print', requireModule('labels'), requirePermission('products.read'), async (req, res) => {
  const body = parse(z.object({ language: z.enum(['zpl', 'tspl']), size: z.enum(['standard', 'half', 'compact']).default('standard'), items: labelItems, localPrinter: z.string().trim().min(1).max(120).optional(), deviceId: objectId.optional(), name: z.string().max(100).optional(), templateName: z.string().max(60).optional(), category: z.enum(['sticky', 'promo', 'wholesale']).default('sticky') }).refine((b) => Boolean(b.localPrinter) !== Boolean(b.deviceId), 'Choose one printer'), req.body);
  const count = body.items.reduce((a, i) => a + i.copies, 0);
  if (count > 10000) throw badRequest('A print batch can contain at most 10,000 labels');
  const data = Buffer.from(labelPayload(body.language, body.items, body.size), 'utf8');
  if (body.localPrinter) {
    if (!serverHasPrinters()) throw new AppError(400, 'USE_BRIDGE', 'The online head-office server has no printers: print through this PC (print window) or its device bridge');
    await printToLocalPrinter(body.localPrinter, data);
  } else {
    const d = await HardwareDevice.findById(body.deviceId).lean();
    if (!d || d.kind !== 'label_printer') throw notFound('Label printer');
    if (d.connection !== 'network' || !d.settings?.host) throw badRequest(`${d.name} is not a network printer: print it through this PC or the device bridge`);
    assertNetworkPrintingAllowed(d.settings.host);
    await sendRaw(d.settings.host, d.settings.port ?? 9100, data);
  }
  void LabelPrintJob.create({
    name: body.name || 'Label batch', templateName: body.templateName, category: body.category, status: 'sent',
    printer: body.localPrinter ?? String(body.deviceId), language: body.language, labelCount: count,
    productCount: new Set(body.items.map((i) => i.name)).size, items: body.items, userId: req.auth!.userId,
  }).catch(() => undefined);
  void audit(req, { action: 'labels.printed', details: { labels: count, printer: body.localPrinter ?? String(body.deviceId), language: body.language } }).catch(() => undefined);
  res.json({ ok: true, labels: count });
});

/** Label printers configured under Hardware (for the print panel; no settings beyond name and connection). */
router.get('/hardware/label-printers', requireModule('labels'), requirePermission('products.read'), async (_req, res) => {
  const rows = await HardwareDevice.find({ kind: 'label_printer', active: true }, { name: 1, connection: 1, 'settings.labelLanguage': 1, status: 1 }).sort({ name: 1 }).lean();
  res.json({ data: rows.map((d) => ({ _id: d._id, name: d.name, connection: d.connection, language: d.settings?.labelLanguage ?? 'zpl', online: Boolean(d.status?.ok), serverCanPrint: d.connection === 'network' && env().DEPLOYMENT_MODE !== 'hq' })) });
});

router.get('/hardware/labels/templates', requireModule('labels'), requirePermission('products.read'), async (_req, res) => {
  const rows = await LabelTemplate.find().sort({ updatedAt: -1, name: 1 }).limit(100).lean();
  res.json({ data: rows });
});

router.post('/hardware/labels/templates', requireModule('labels'), requirePermission('products.manage'), async (req, res) => {
  const body = parse(labelTemplateSchema, req.body);
  const row = await LabelTemplate.create({ ...body, createdBy: req.auth!.userId, updatedBy: req.auth!.userId });
  res.status(201).json({ data: row });
});

router.put('/hardware/labels/templates/:id', requireModule('labels'), requirePermission('products.manage'), async (req, res) => {
  const id = idParam(req.params.id);
  const body = parse(labelTemplateSchema, req.body);
  const row = await LabelTemplate.findOneAndUpdate({ _id: id }, { $set: { ...body, updatedBy: req.auth!.userId } }, { new: true, runValidators: true });
  if (!row) throw notFound('Label template');
  res.json({ data: row });
});

router.delete('/hardware/labels/templates/:id', requireModule('labels'), requirePermission('products.manage'), async (req, res) => {
  const row = await LabelTemplate.findOneAndDelete({ _id: idParam(req.params.id) });
  if (!row) throw notFound('Label template');
  res.json({ ok: true });
});

router.get('/hardware/labels/overview', requireModule('labels'), requirePermission('products.read'), async (req, res) => {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const get = (key: string) => parts.find((p) => p.type === key)?.value ?? '';
  const today = new Date(`${get('year')}-${get('month')}-${get('day')}T00:00:00+03:00`);
  const tenantId = req.tenant!._id;
  const [templateCount, printerCount, todayRows, dialogCount, recentJobs] = await Promise.all([
    LabelTemplate.countDocuments(),
    HardwareDevice.countDocuments({ kind: 'label_printer', active: true, 'status.ok': true }),
    LabelPrintJob.aggregate([{ $match: { tenantId, createdAt: { $gte: today }, status: 'sent' } }, { $group: { _id: null, labels: { $sum: '$labelCount' }, batches: { $sum: 1 } } }]),
    LabelPrintJob.countDocuments({ createdAt: { $gte: today }, status: 'dialog_opened' }),
    LabelPrintJob.find({}, { name: 1, templateName: 1, category: 1, status: 1, printer: 1, labelCount: 1, productCount: 1, items: 1, createdAt: 1 }).sort({ createdAt: -1 }).limit(8).lean(),
  ]);
  const labelsToday = todayRows[0]?.labels ?? 0;
  const batchesToday = todayRows[0]?.batches ?? 0;
  res.json({ data: { labelsToday, batchesToday, dialogCount, templateCount, printerCount, recentJobs } });
});

router.get('/hardware/labels/jobs', requireModule('labels'), requirePermission('products.read'), async (req, res) => {
  const { page, limit } = parse(z.object({ page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(25) }), req.query);
  const [rows, total] = await Promise.all([
    LabelPrintJob.find({}, { name: 1, templateName: 1, category: 1, status: 1, printer: 1, language: 1, labelCount: 1, productCount: 1, createdAt: 1, error: 1 }).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    LabelPrintJob.countDocuments(),
  ]);
  res.json({ data: rows, total, page, limit });
});

router.get('/hardware/labels/jobs/:id', requireModule('labels'), requirePermission('products.read'), async (req, res) => {
  const row = await LabelPrintJob.findById(idParam(req.params.id)).lean();
  if (!row) throw notFound('Label print job');
  res.json({ data: row });
});

/** Browser and bridge print paths report their outcome here; direct server print jobs are recorded below. */
router.post('/hardware/labels/jobs', requireModule('labels'), requirePermission('products.read'), async (req, res) => {
  const body = parse(printJobSchema, req.body);
  if (body.items.reduce((sum, item) => sum + item.copies, 0) > 10000) throw badRequest('A print batch can contain at most 10,000 labels');
  const productCount = new Set(body.items.map((i) => i.name)).size;
  const row = await LabelPrintJob.create({ ...body, productCount, userId: req.auth!.userId });
  res.status(201).json({ data: row });
});

export const hardwareRoutes = router;
