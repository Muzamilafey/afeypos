import http from 'node:http';
import { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EtrProgramTimsAdapter } from '../src/integrations/tims/etrProgram.js';
import { mapTremolG03Error, TremolZfpClient } from '../src/integrations/etims/tremol.js';
import type { EtrInvoice } from '../src/integrations/etims/etr.js';
import type { IntegrationConfig } from '../src/models/index.js';
import { FiscalTransaction, IntegrationConfig as IntegrationConfigModel, Job } from '../src/models/index.js';
import { runAsPlatform, runInTenant } from '../src/lib/context.js';
import { drainJobs } from '../src/jobs/queue.js';
import { setupApp, teardown, registerTenant, createProduct, openShift, rid, type Ctx } from './helpers.js';

describe('legacy TIMS adapter boundary', () => {
  const adapter = new EtrProgramTimsAdapter({} as InstanceType<typeof IntegrationConfig>);

  it('stays disabled until a complete, enabled and KRA-approved G03 configuration exists', () => {
    expect(adapter.getCapabilities()).toEqual({
      submitInvoice: false,
      submitCreditNote: false,
      transactionStatus: false,
      safeResend: false,
      localOnly: true,
      documentation: 'awaiting_vendor_documentation',
    });
  });

  it('never sends requests or fabricates a fiscal signature when the approval gate is closed', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(adapter.submitInvoice({} as any)).rejects.toMatchObject({ status: 501, retryable: false });
    await expect(adapter.submitCreditNote({} as any)).rejects.toMatchObject({ status: 501, retryable: false });
    await expect(adapter.testConnection()).rejects.toMatchObject({ status: 501, retryable: false });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

type G03Call = { name: string; params: Record<string, string> };
type LookupMode = 'found' | 'not_found' | 'unknown';
const g03State: {
  calls: G03Call[];
  closeTimeouts: number;
  openReceiptReads: number;
  zReportRequired: boolean;
  lookupMode: LookupMode;
  receiptSequence: number;
  dateOffsetMs: number;
} = { calls: [], closeTimeouts: 0, openReceiptReads: 0, zReportRequired: false, lookupMode: 'found', receiptSequence: 0, dateOffsetMs: 0 };

function resetG03State() {
  g03State.calls.length = 0;
  g03State.closeTimeouts = 0;
  g03State.openReceiptReads = 0;
  g03State.zReportRequired = false;
  g03State.lookupMode = 'found';
  g03State.receiptSequence = 0;
  g03State.dateOffsetMs = 0;
}

function parseDirectPath(path: string): G03Call {
  const decoded = path.replace(/^\//, '');
  const match = decoded.match(/^([^()]+)\((.*)\)$/);
  if (!match) return { name: decoded, params: {} };
  const params = Object.fromEntries(match[2]!.split(',').filter(Boolean).map((part) => {
    const at = part.indexOf('=');
    return [part.slice(0, at), decodeURIComponent(part.slice(at + 1))];
  }));
  return { name: match[1]!, params };
}

function signature(traderSystemInvoiceNo = '') {
  g03State.receiptSequence += 1;
  const cuInvoiceNumber = `012026001234${String(g03State.receiptSequence).padStart(6, '0')}`;
  return {
    cuSerialNumber: 'KRAMW0122026001234', cuInvoiceNumber, internalReceiptNumber: String(g03State.receiptSequence).padStart(6, '0'),
    qrCode: `https://itax.kra.go.ke/KRA-Portal/invoiceChk.htm?invoiceNo=${cuInvoiceNumber}`,
    fiscalSignature: `SIG${g03State.receiptSequence}`, signedTimestamp: '2026-12-18T13:30:15+03:00',
    kraTransmissionStatus: 'TRANSMITTED', traderSystemInvoiceNo,
  };
}

let server: http.Server;
let g03Url = '';
let ctx: Ctx;
let tenant: Awaited<ReturnType<typeof registerTenant>>;
let tillId = '';
let product: any;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const call = parseDirectPath(req.url ?? '/');
    g03State.calls.push(call);
    res.setHeader('content-type', 'application/json');
    const ok = (data: Record<string, unknown> = {}) => res.end(JSON.stringify({ status: 'OK', errorCode: '00', ...data }));
    if (call.name === 'ReadStatus') {
      if (g03State.zReportRequired) return res.end(JSON.stringify({ status: 'ERROR', errorCode: '0A', message: 'ERR_Z_REPORT_REQUIRED' }));
      const openReceipt = g03State.openReceiptReads > 0;
      if (openReceipt) g03State.openReceiptReads -= 1;
      return ok({ isOnline: true, paperOk: true, zReportRequired: false, openReceipt });
    }
    if (call.name === 'ReadSerialNumbers') return ok({ cuSerialNumber: 'KRAMW0122026001234', fiscalMemoryNumber: 'FM-G03-001' });
    if (call.name === 'ReadVersion') return ok({ model: 'TREMOL G03', firmwareVersion: '3.4.1' });
    if (call.name === 'ReadDateTime') return ok({ deviceDateTime: new Date(Date.now() + g03State.dateOffsetMs).toISOString() });
    if (call.name === 'ReadInvoiceByTraderNo') {
      if (g03State.lookupMode === 'not_found') return ok({ found: false });
      if (g03State.lookupMode === 'unknown') return ok({ status: 'OK' });
      return ok({ found: true, fiscalData: signature(call.params.traderSystemInvoiceNo) });
    }
    if (call.name === 'ReadLastReceiptInfo') {
      if (g03State.lookupMode === 'unknown') return ok({ found: false });
      return ok({ found: false });
    }
    if (call.name === 'CloseReceipt') {
      if (g03State.closeTimeouts > 0) {
        g03State.closeTimeouts -= 1;
        res.destroy();
        return;
      }
      return ok({ fiscalData: signature() });
    }
    if (call.name === 'CancelReceipt' || call.name === 'OpenInvoice' || call.name === 'SellPLUwithSpecifiedVAT' || call.name === 'Payment' || call.name === 'PrintXReport' || call.name === 'PrintZReport' || call.name === 'finddevice' || call.name === 'settings') return ok();
    return ok();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  g03Url = `http://127.0.0.1:${(server.address() as any).port}/`;

  ctx = await setupApp();
  tenant = await registerTenant(ctx.api, 'g03shop', 'supermarket', {}, ['etims']);
  tillId = tenant.locations.tills[0]._id;
  await openShift(tenant.client, tillId);
  product = await createProduct(tenant.client, {
    name: 'Amoxicillin 500mg', sku: 'AMOX500', prices: { retail: 25000 }, taxRateBp: 1600,
    tims: { taxCode: 'B', hsCode: '3004.10.00' }, etims: { itemClsCd: '5059690800' },
    openingStock: [{ warehouseId: tenant.locations.warehouses[0]._id, qty: 100 }],
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  await teardown();
});

async function createG03Config(kraApproved: boolean) {
  const cfg = await tenant.client.post('/settings/integrations', {
    kind: 'tims', provider: 'etr', name: `G03 ${new Types.ObjectId().toString().slice(-6)}`, environment: 'production',
    settings: {
      tin: 'P051234567X', cuSerial: `G03-${new Types.ObjectId().toString()}`, connection: 'tremol_g03',
      url: g03Url, deviceLink: 'serial', comPort: 'COM3', baudRate: 115200, operatorNumber: 1,
      deviceType: 'G03_TYPE_B', kraApproved, timeoutSeconds: 5,
    },
    secrets: { operatorPass: '0000' },
  });
  expect(cfg.status).toBe(201);
  return cfg.body.data.id as string;
}

async function sell(configId: string) {
  return tenant.client.post('/sales', {
    clientRequestId: rid(), tillId, etimsConfigId: configId,
    lines: [{ productId: product._id, qty: 2 }], payments: [{ method: 'cash', amountCents: 50000 }],
  }).then((r) => r.body.data);
}

async function runTimsJobs() {
  await runAsPlatform(() => Job.updateMany({ type: 'tims.submit', status: 'queued' }, { $set: { runAt: new Date(0) } }));
  await drainJobs();
}

const invoice = (overrides: Partial<EtrInvoice> = {}): EtrInvoice => ({
  type: 'sale', invoiceNumber: 'POS-G03-0001', sequence: 1, dateTime: new Date().toISOString(),
  seller: { name: 'Example Shop', pin: 'P051234567X' }, buyer: { pin: null, name: null, phone: null }, cashier: 'Cashier', payment: 'cash',
  payments: [{ type: 'cash', amount: 500 }],
  items: [{ name: 'AMOXICILLIN 500MG', code: 'AMOX500', hsCode: '3004.10.00', quantity: 2, unit: 'pc', unitPrice: 250, discount: 0, total: 500, taxCode: 'B', taxRate: 16, taxAmount: 68.97 }],
  totals: { taxable: 431.03, tax: 68.97, total: 500, byTax: [{ code: 'B', rate: 16, taxable: 431.03, tax: 68.97 }] },
  ...overrides,
});

describe('Kenya Tremol G03 TIMS boundary and command pipeline', () => {
  it('does not contact ZFPLab when the KRA approval flag is false', async () => {
    resetG03State();
    const configId = await createG03Config(false);
    const sale = await sell(configId);
    await runTimsJobs();
    expect(g03State.calls).toHaveLength(0);
    expect((await tenant.client.get(`/sales/${sale._id}`)).body.data.tims).toMatchObject({ status: 'failed', error: expect.stringContaining('KRA-approved') });

    const test = await tenant.client.post(`/settings/integrations/${configId}/test`, {});
    expect(test.body.data).toMatchObject({ ok: false, contacted: false });
    expect(g03State.calls).toHaveLength(0);
  });

  it('handshakes in the documented order, persists device health, and flags clock drift above five minutes', async () => {
    resetG03State();
    g03State.dateOffsetMs = 6 * 60_000;
    const configId = await createG03Config(true);
    const test = await tenant.client.post(`/settings/integrations/${configId}/test`, {});
    expect(test.body.data).toMatchObject({ ok: true, contacted: true, health: { cuSerialNumber: 'KRAMW0122026001234', firmwareVersion: '3.4.1', clockWarning: true } });
    expect(g03State.calls.map((call) => call.name).filter((name) => name !== 'settings')).toEqual(['finddevice', 'ReadSerialNumbers', 'ReadVersion', 'ReadDateTime', 'ReadStatus']);
    const cfg = await runInTenant(new Types.ObjectId(String(tenant.tenant.id ?? tenant.tenant._id)), () => IntegrationConfigModel.findById(configId).lean());
    expect(cfg?.settings).toMatchObject({ cuSerial: 'KRAMW0122026001234', firmwareVersion: '3.4.1' });
    expect(cfg?.settings?.lastHandshakeAt).toBeTruthy();
  });

  it('signs B2C invoices and sends B2B PINs, all five VAT classes, discounts, and cent-safe amounts', async () => {
    resetG03State();
    const configId = await createG03Config(true);
    const sale = await sell(configId);
    await runTimsJobs();
    const persisted = (await tenant.client.get(`/sales/${sale._id}`)).body.data.tims;
    expect(persisted).toMatchObject({ status: 'signed', cuSerial: 'KRAMW0122026001234', qrUrl: expect.stringContaining('itax.kra.go.ke'), cuInvoiceNo: expect.any(String) });
    const open = g03State.calls.find((call) => call.name === 'OpenInvoice');
    expect(open?.params).toMatchObject({ docType: '01', buyerPin: '', traderSystemInvoiceNo: sale.number });
    expect(g03State.calls.find((call) => call.name === 'Payment')?.params).toMatchObject({ paymentType: '0', amount: '500.00' });

    resetG03State();
    const client = new TremolZfpClient({ url: g03Url, operatorNum: '1', operatorPass: '0000', requireOperatorPassword: true, cuSerial: 'KRAMW0122026001234' });
    const lines = ['A', 'B', 'C', 'D', 'E'].map((taxCode) => ({ ...invoice().items[0]!, taxCode, discount: 12.5, name: 'Élite Amoxicillin Very Long Item Description For Display' }));
    await client.signG03Invoice(invoice({
      invoiceNumber: 'POS-G03-B2B-001', buyer: { pin: 'P051234567X', name: 'ACME HEALTH CLINIC LTD', phone: '0712345678' },
      items: lines,
    }));
    expect(g03State.calls.find((call) => call.name === 'OpenInvoice')?.params).toMatchObject({ docType: '01', buyerPin: 'P051234567X', buyerName: 'ACME HEALTH CLINIC LTD' });
    const sells = g03State.calls.filter((call) => call.name === 'SellPLUwithSpecifiedVAT');
    expect(sells.map((call) => call.params.vatClass)).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(sells[0]?.params).toMatchObject({ name: 'Elite Amoxicillin Very Long Item Des', price: '250.00', quantity: '2.000', discountPercent: '2.50', discountAmount: '12.50' });

    resetG03State();
    await expect(client.signG03Invoice(invoice({ buyer: { pin: 'INVALID', name: 'bad' } }))).rejects.toMatchObject({ body: { code: 'REJECTED_INVALID_PIN' } });
    expect(g03State.calls).toHaveLength(0);
  });

  it('looks up a timed-out close and records the found signature without opening a duplicate invoice', async () => {
    resetG03State();
    g03State.closeTimeouts = 1;
    g03State.lookupMode = 'found';
    const configId = await createG03Config(true);
    const sale = await sell(configId);
    await runTimsJobs();
    await runTimsJobs();
    const persisted = (await tenant.client.get(`/sales/${sale._id}`)).body.data.tims;
    expect(persisted).toMatchObject({ status: 'signed', via: 'status_query', cuSerial: 'KRAMW0122026001234' });
    expect(g03State.calls.filter((call) => call.name === 'OpenInvoice')).toHaveLength(1);
    expect(g03State.calls.filter((call) => call.name === 'ReadInvoiceByTraderNo')).toHaveLength(1);
  });

  it('re-signs only after the G03 explicitly reports found:false', async () => {
    resetG03State();
    g03State.closeTimeouts = 1;
    g03State.lookupMode = 'not_found';
    const configId = await createG03Config(true);
    const sale = await sell(configId);
    await runTimsJobs();
    await runTimsJobs();
    expect((await tenant.client.get(`/sales/${sale._id}`)).body.data.tims.status).toBe('signed');
    expect(g03State.calls.filter((call) => call.name === 'ReadInvoiceByTraderNo')).toHaveLength(1);
    expect(g03State.calls.filter((call) => call.name === 'OpenInvoice')).toHaveLength(2);
  });

  it('cancels a stale open receipt before opening a sale and records the recovery first', async () => {
    resetG03State();
    g03State.openReceiptReads = 1;
    const configId = await createG03Config(true);
    const sale = await sell(configId);
    await runTimsJobs();
    const names = g03State.calls.map((call) => call.name);
    expect(names.indexOf('CancelReceipt')).toBeGreaterThan(-1);
    expect(names.indexOf('CancelReceipt')).toBeLessThan(names.indexOf('OpenInvoice'));
    const log = await runInTenant(new Types.ObjectId(String(tenant.tenant.id ?? tenant.tenant._id)), () => FiscalTransaction.find({ docId: sale._id }).sort({ at: 1 }).lean());
    expect(log.some((row) => row.operation === 'reconcile' && row.outcome === 'open_receipt_recovered')).toBe(true);
  });

  it('requires a CU invoice reference for credit notes and maps the Z-report lock to an actionable rejection', async () => {
    resetG03State();
    const client = new TremolZfpClient({ url: g03Url, operatorPass: '0000', requireOperatorPassword: true });
    await expect(client.signG03Invoice(invoice({ type: 'credit_note', relevantInvoiceNumber: '' }))).rejects.toMatchObject({ body: { code: 'REJECTED_INVALID_ORIGINAL_INVOICE' } });
    expect(g03State.calls).toHaveLength(0);
    await client.signG03Invoice(invoice({ type: 'credit_note', relevantInvoiceNumber: '01202600123400000891' }));
    expect(g03State.calls.find((call) => call.name === 'OpenInvoice')?.params).toMatchObject({ docType: '02', originalCuInvoiceNo: '01202600123400000891' });

    resetG03State();
    g03State.zReportRequired = true;
    const configId = await createG03Config(true);
    const sale = await sell(configId);
    await runTimsJobs();
    expect((await tenant.client.get(`/sales/${sale._id}`)).body.data.tims).toMatchObject({ status: 'rejected', error: expect.stringContaining('manager must run the daily Z report') });
    expect(g03State.calls.some((call) => call.name === 'OpenInvoice')).toBe(false);
    expect(mapTremolG03Error('0x0A').domainCode).toBe('BLOCKED_Z_REPORT_REQUIRED');
  });

  it('runs X and Z reports under the existing device lease and writes an audit record', async () => {
    resetG03State();
    const configId = await createG03Config(true);
    const x = await tenant.client.post('/tims/reports/x', { configId });
    const z = await tenant.client.post('/tims/reports/Z', { configId });
    expect(x.body.data).toMatchObject({ type: 'X' });
    expect(z.body.data).toMatchObject({ type: 'Z' });
    expect(g03State.calls.map((call) => call.name)).toContain('PrintXReport');
    expect(g03State.calls.map((call) => call.name)).toContain('PrintZReport');
    const rows = await runInTenant(new Types.ObjectId(String(tenant.tenant.id ?? tenant.tenant._id)), () => FiscalTransaction.find({ configId }).lean());
    expect(rows.filter((row) => row.operation === 'report')).toHaveLength(2);
  });
});
