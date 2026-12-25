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

describe('TIMS adapter approval boundary', () => {
  const adapter = new EtrProgramTimsAdapter({} as InstanceType<typeof IntegrationConfig>);

  it('stays disabled until an enabled, complete and KRA-approved G03 configuration exists', () => {
    expect(adapter.getCapabilities()).toEqual({
      submitInvoice: false, submitCreditNote: false, transactionStatus: false,
      safeResend: false, localOnly: true, documentation: 'awaiting_vendor_documentation',
    });
  });

  it('sends no request and fabricates no signature while approval is closed', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(adapter.submitInvoice({} as any)).rejects.toMatchObject({ status: 501, retryable: false });
    await expect(adapter.submitCreditNote({} as any)).rejects.toMatchObject({ status: 501, retryable: false });
    await expect(adapter.testConnection()).rejects.toMatchObject({ status: 501, retryable: false });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

type G03Call = { name: string; params: Record<string, string> };
const g03State = {
  calls: [] as G03Call[], serial: 'KRAMW0122026001234', closeTimeouts: 0,
  isOpen: false, initiallyOpen: false, zReportRequired: false, dateOffsetMs: 0, receiptSequence: 0,
  rejectSell: false,
  hsClassByCode: {
    '3004.10.00': 'A',
    '0001.00.01': 'E', '0002.00.02': 'A', '0003.00.03': 'C', '0004.00.04': 'D', '0005.00.05': 'B',
  } as Record<string, string>,
  vatRates: { A: 16, B: 8, C: 0, D: 0, E: 0 } as Record<string, number>,
  grossByClass: { A: 0, B: 0, C: 0, D: 0, E: 0 } as Record<string, number>,
};

function resetG03State() {
  g03State.calls.length = 0;
  g03State.closeTimeouts = 0;
  g03State.isOpen = false;
  g03State.initiallyOpen = false;
  g03State.zReportRequired = false;
  g03State.dateOffsetMs = 0;
  g03State.rejectSell = false;
  g03State.hsClassByCode = {
    '3004.10.00': 'A',
    '0001.00.01': 'E', '0002.00.02': 'A', '0003.00.03': 'C', '0004.00.04': 'D', '0005.00.05': 'B',
  };
  g03State.vatRates = { A: 16, B: 8, C: 0, D: 0, E: 0 };
  g03State.grossByClass = { A: 0, B: 0, C: 0, D: 0, E: 0 };
}

function parseDirectPath(path: string): G03Call {
  const decoded = decodeURIComponent(path.replace(/^\//, ''));
  const match = decoded.match(/^([^()]+)\((.*)\)$/);
  if (!match) return { name: decoded, params: {} };
  const params = Object.fromEntries(match[2]!.split(',').filter(Boolean).map((part) => {
    const at = part.indexOf('=');
    return [part.slice(0, at), part.slice(at + 1)];
  }));
  return { name: match[1]!, params };
}

function xmlResult(data: Record<string, string> = {}, code = 0, error?: { ste1: string; ste2: string; message: string }) {
  const fields = Object.entries(data).map(([name, value]) => `<Res Name="${name}" Value="${value}"/>`).join('');
  const err = error ? `<Err STE1="${error.ste1}" STE2="${error.ste2}"/><Message>${error.message}</Message>` : '';
  return `<Res Code="${code}">${err}${fields}</Res>`;
}

function deviceDateTime() {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Nairobi', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(Date.now() + g03State.dateOffsetMs));
  const value = (name: string) => parts.find((part) => part.type === name)?.value ?? '00';
  return `${value('day')}-${value('month')}-${value('year')} ${value('hour')}:${value('minute')}`;
}

function fiscalInvoice() {
  g03State.receiptSequence += 1;
  const cuInvoiceNo = `012026001234${String(g03State.receiptSequence).padStart(7, '0')}`;
  return { InvoiceNum: cuInvoiceNo, QRcode: `https://itax.kra.go.ke/KRA-Portal/invoiceChk.htm?invoiceNo=${cuInvoiceNo}` };
}

let server: http.Server;
let g03Url = '';
let ctx: Ctx;
let tenant: Awaited<ReturnType<typeof registerTenant>>;
let tillId = '';
let product: any;
let serialSequence = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const call = parseDirectPath(req.url ?? '/');
    g03State.calls.push(call);
    res.setHeader('content-type', 'application/xml');
    const ok = (data: Record<string, string> = {}) => res.end(xmlResult(data));
    if (call.name === 'ReadStatus') return ok({ Opened_Fiscal_Receipt: g03State.isOpen || g03State.initiallyOpen ? '1' : '0' });
    if (call.name === 'ReadCUnumbers') return ok({ SerialNumber: g03State.serial, PINnumber: 'P051234567X' });
    if (call.name === 'ReadVersion') return ok({ Model: 'TREMOL G03', Version: 'G03 3.4.1' });
    if (call.name === 'ReadDateTime') return ok({ DateTime: deviceDateTime() });
    if (call.name === 'ReadCurrentReceiptInfo') {
      const data: Record<string, string> = { OptionIsReceiptOpened: g03State.isOpen || g03State.initiallyOpen ? '1' : '0' };
      for (const taxClass of ['A', 'B', 'C', 'D', 'E']) data[`SubtotalAmountVATG${taxClass}`] = g03State.grossByClass[taxClass]!.toFixed(2);
      g03State.initiallyOpen = false;
      return ok(data);
    }
    if (call.name === 'ReadVATrates') return ok(Object.fromEntries(Object.entries(g03State.vatRates).map(([code, rate]) => [`VATrate${code}`, `${Number(rate).toFixed(2)}%`])));
    if (call.name === 'ReadHScodeNumber') return ok({ HScodesNumber: String(Object.keys(g03State.hsClassByCode).length).padStart(4, '0') });
    if (call.name === 'ReadHScode') {
      const rows = Object.entries(g03State.hsClassByCode);
      const [code, taxClass] = rows[Number(call.params.HS_Number) - 1] ?? ['', 'A'];
      const taxRate = taxClass === 'A' ? 16 : taxClass === 'B' ? 8 : 0;
      return ok({
        HS_Number: String(call.params.HS_Number ?? '').padStart(4, '0'),
        HS_Code: code!,
        HS_Name: code === '3004.10.00' ? 'Medicine' : `Test ${taxClass}`,
        OptionTaxable: taxClass === 'E' ? '1' : '0',
        MesureUnit: 'PCS',
        VAT_Rate: taxRate.toFixed(2),
      });
    }
    if (call.name === 'OpenReceipt' || call.name === 'OpenInvoiceWithFreeCustomerData' || call.name === 'OpenCreditNoteWithFreeCustomerData') {
      if (g03State.zReportRequired) return res.end(xmlResult({}, 40, { ste1: '30', ste2: '33', message: 'Z daily report is not zero' }));
      g03State.isOpen = true;
      return ok();
    }
    if (call.name === 'SellPLUfromExtDB' || call.name === 'SellPLUfromExtDB_HS') {
      if (g03State.rejectSell) return res.end(xmlResult({}, 42, { ste1: '00', ste2: '00', message: 'test item rejected' }));
      const taxClass = call.params.OptionVATClass ?? g03State.hsClassByCode[call.params.HSCode ?? ''];
      const gross = Number(call.params.Price) * Number(call.params.Quantity ?? '1') * (1 + Number(call.params.DiscAddP ?? '0') / 100);
      if (taxClass) g03State.grossByClass[taxClass] = (g03State.grossByClass[taxClass] ?? 0) + gross;
      return ok();
    }
    if (call.name === 'CancelReceipt') {
      g03State.isOpen = false;
      g03State.initiallyOpen = false;
      g03State.grossByClass = { A: 0, B: 0, C: 0, D: 0, E: 0 };
      return ok();
    }
    if (call.name === 'CloseReceipt') {
      if (g03State.closeTimeouts > 0) {
        g03State.closeTimeouts -= 1;
        res.destroy();
        return;
      }
      g03State.isOpen = false;
      return ok(fiscalInvoice());
    }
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
    tims: { taxCode: 'A', hsCode: '3004.10.00', hsName: 'Medicine' }, etims: { itemClsCd: '5059690800' },
    openingStock: [{ warehouseId: tenant.locations.warehouses[0]._id, qty: 100 }],
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  await teardown();
});

async function createG03Config(kraApproved: boolean, deviceType: 'G03_TYPE_B' | 'G03_TYPE_C' = 'G03_TYPE_B') {
  const serial = `KRAMW0122026${String(++serialSequence).padStart(7, '0')}`;
  g03State.serial = serial;
  const cfg = await tenant.client.post('/settings/integrations', {
    kind: 'tims', provider: 'etr', name: `G03 ${new Types.ObjectId().toString().slice(-6)}`, environment: 'production',
    settings: {
      tin: 'P051234567X', cuSerial: serial, connection: 'tremol_g03', url: g03Url,
      deviceLink: 'serial', comPort: 'COM3', baudRate: 115200,
      deviceType, kraApproved, timeoutSeconds: 5,
    },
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

const item = (taxCode = 'B', taxRate = 16, hsName = 'Medicine') => {
  const total = 487.5;
  const taxAmount = Math.round((total - total / (1 + taxRate / 100)) * 100) / 100;
  return { name: 'AMOXICILLIN 500MG', code: 'AMOX500', hsCode: '3004.10.00', hsName, quantity: 2, unit: 'pcs', unitPrice: 250, discount: 12.5, total, taxCode, taxRate, taxAmount };
};

const invoice = (overrides: Partial<EtrInvoice> = {}): EtrInvoice => {
  const line = item();
  const byTax = [{ code: 'B', rate: 16, taxable: line.total - line.taxAmount, tax: line.taxAmount }];
  return {
    type: 'sale', invoiceNumber: 'POSG030001', sequence: 1, dateTime: new Date().toISOString(),
    seller: { name: 'Example Shop', pin: 'P051234567X' }, buyer: { pin: null, name: null, phone: null }, cashier: 'Cashier', payment: 'cash',
    payments: [{ type: 'cash', amount: 487.5 }], items: [line],
    totals: { taxable: byTax[0]!.taxable, tax: byTax[0]!.tax, total: 487.5, byTax },
    ...overrides,
  };
};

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

  it('uses SDK result fields and the documented read-only handshake order', async () => {
    resetG03State();
    g03State.dateOffsetMs = 6 * 60_000;
    const configId = await createG03Config(true);
    const test = await tenant.client.post(`/settings/integrations/${configId}/test`, {});
    expect(test.body.data).toMatchObject({ ok: true, contacted: true, health: { cuSerialNumber: g03State.serial, firmwareVersion: 'G03 3.4.1', clockWarning: true, vatRates: { A: 16, B: 8, C: 0, D: 0, E: 0 } } });
    expect(g03State.calls.map((call) => call.name)).toEqual(['settings', 'ReadStatus', 'ReadCUnumbers', 'ReadVersion', 'ReadDateTime', 'ReadCurrentReceiptInfo', 'ReadVATrates']);
    const cfg = await runInTenant(new Types.ObjectId(String(tenant.tenant.id ?? tenant.tenant._id)), () => IntegrationConfigModel.findById(configId).lean());
    expect(cfg?.settings).toMatchObject({ cuSerial: g03State.serial, firmwareVersion: 'G03 3.4.1' });
    expect(cfg?.settings?.lastHandshakeAt).toBeTruthy();
  });

  it('accepts G03 Type C and runs the same documented read-only device handshake', async () => {
    resetG03State();
    const configId = await createG03Config(true, 'G03_TYPE_C');
    const test = await tenant.client.post(`/settings/integrations/${configId}/test`, {});
    expect(test.body.data).toMatchObject({ ok: true, contacted: true, health: { model: 'TREMOL G03', configuredDeviceType: 'G03_TYPE_C', cuSerialNumber: g03State.serial } });
    expect(g03State.calls.map((call) => call.name)).toEqual(['settings', 'ReadStatus', 'ReadCUnumbers', 'ReadVersion', 'ReadDateTime', 'ReadCurrentReceiptInfo', 'ReadVATrates']);
    expect(g03State.calls.some((call) => call.name === 'OpenReceipt' || call.name === 'CloseReceipt')).toBe(false);
  });

  it('shows G03 TIMS capabilities on the fiscal devices page and tests the real adapter', async () => {
    resetG03State();
    const configId = await createG03Config(true);
    const devices = await tenant.client.get('/fiscal/devices');
    const device = devices.body.data.find((row: any) => String(row.id) === configId);
    expect(device).toMatchObject({ protocolStatus: 'partially_verified', capabilities: { submitInvoice: true, submitCreditNote: true, transactionStatus: false, safeResend: false, localOnly: true } });
    expect(device.warnings.some((warning: string) => warning.includes('G03 does not expose a safe invoice status lookup'))).toBe(true);

    const result = await tenant.client.post(`/fiscal/devices/${configId}/test`, {});
    expect(result.body.data).toMatchObject({ state: 'online', vatRates: { A: 16, B: 8, C: 0, D: 0, E: 0 }, capabilities: { submitInvoice: true, transactionStatus: false, safeResend: false } });
    expect(result.body.data.message).toContain('VAT groups A 16%, B 8%, C 0%, D 0%, E 0%');
    expect(g03State.calls.map((call) => call.name)).toContain('ReadCUnumbers');
  });

  it('opens a B2C sale, sends the supported HS command, validates VAT groups and reads CloseReceipt invoice/QR', async () => {
    resetG03State();
    const configId = await createG03Config(true);
    const sale = await sell(configId);
    await runTimsJobs();
    const persisted = (await tenant.client.get(`/sales/${sale._id}`)).body.data.tims;
    expect(persisted).toMatchObject({ status: 'signed', cuSerial: g03State.serial, qrUrl: expect.stringContaining('itax.kra.go.ke'), cuInvoiceNo: expect.any(String) });
    expect(persisted).not.toHaveProperty('rcptNo');
    expect(g03State.calls.find((call) => call.name === 'OpenReceipt')?.params).toMatchObject({ OptionReceiptFormat: '1' });
    expect(g03State.calls.find((call) => call.name === 'SellPLUfromExtDB_HS')?.params).toMatchObject({ NamePLU: 'Amoxicillin 500mg', Price: '250.00', HSCode: '3004.10.00', Quantity: '2.000', DiscAddP: '0.00' });
    expect(g03State.calls.map((call) => call.name).indexOf('ReadVATrates')).toBeLessThan(g03State.calls.map((call) => call.name).indexOf('OpenReceipt'));
    expect(g03State.calls.some((call) => call.name === 'SellPLUwithSpecifiedVAT')).toBe(false);
    expect(g03State.calls.filter((call) => call.name === 'CloseReceipt')).toHaveLength(1);
    expect(g03State.calls.some((call) => call.name === 'Payment')).toBe(false);
  });

  it('holds sales without worker jobs while TIMS is off, then signs them on re-enable', async () => {
    resetG03State();
    const configId = await createG03Config(true);
    expect((await tenant.client.patch(`/settings/integrations/${configId}`, { enabled: false })).status).toBe(200);

    const sale = await sell(configId);
    const pending = (await tenant.client.get(`/sales/${sale._id}`)).body.data.tims;
    expect(pending).toMatchObject({ status: 'pending', configId, queuedWithoutService: true });
    expect(pending.invcNo).toBeUndefined();
    const queuedJobs = await runInTenant(new Types.ObjectId(String(tenant.tenant.id ?? tenant.tenant._id)), () => Job.countDocuments({ type: 'tims.submit', 'payload.id': String(sale._id), status: { $in: ['queued', 'running'] } }));
    expect(queuedJobs).toBe(0);
    expect(g03State.calls).toHaveLength(0);

    expect((await tenant.client.patch(`/settings/integrations/${configId}`, { enabled: true })).status).toBe(200);
    await runTimsJobs();
    expect((await tenant.client.get(`/sales/${sale._id}`)).body.data.tims).toMatchObject({ status: 'signed', configId, cuSerial: g03State.serial });
    expect(g03State.calls.filter((call) => call.name === 'CloseReceipt')).toHaveLength(1);
  });

  it('uses documented B2B and credit-note open calls and selects G03 classes from product VAT rates', async () => {
    resetG03State();
    const client = new TremolZfpClient({
      url: g03Url,
      cuSerial: g03State.serial,
    });
    const lines = [item('A', 0), item('B', 16), item('C', 0), item('D', 0), item('E', 8)].map((line, index) => ({
      ...line,
      hsCode: ['0001.00.01', '0002.00.02', '0003.00.03', '0004.00.04', '0005.00.05'][index]!,
    }));
    const byTax = lines.map((line) => ({ code: line.taxCode, rate: line.taxRate, taxable: line.total - line.taxAmount, tax: line.taxAmount }));
    await client.signG03Invoice(invoice({
      invoiceNumber: 'POSG03B2B01', buyer: { pin: 'P051234567X', name: 'ACME HEALTH CLINIC LTD', phone: '0712345678' }, items: lines,
      totals: { taxable: byTax.reduce((s, x) => s + x.taxable, 0), tax: byTax.reduce((s, x) => s + x.tax, 0), total: 5 * 487.5, byTax },
    }));
    expect(g03State.calls.find((call) => call.name === 'OpenInvoiceWithFreeCustomerData')?.params).toMatchObject({ ClientPINnum: 'P051234567X', CompanyName: 'ACME HEALTH CLINIC LTD' });
    const sells = g03State.calls.filter((call) => call.name === 'SellPLUfromExtDB_HS');
    expect(sells.map((call) => call.params.HSCode)).toEqual(['0001.00.01', '0002.00.02', '0003.00.03', '0004.00.04', '0005.00.05']);
    expect(sells.some((call) => call.params.OptionVATClass)).toBe(false);
    expect(sells[0]?.params).toMatchObject({ Price: '250.00', Quantity: '2.000', DiscAddP: '-2.50' });

    resetG03State();
    await expect(client.signG03Invoice(invoice({ buyer: { pin: 'INVALID', name: 'bad' } }))).rejects.toMatchObject({ body: { code: 'REJECTED_INVALID_PIN' } });
    expect(g03State.calls).toHaveLength(0);

    resetG03State();
    await client.signG03Invoice(invoice({ type: 'credit_note', relevantInvoiceNumber: '0120260012340000089' }));
    expect(g03State.calls.find((call) => call.name === 'OpenCreditNoteWithFreeCustomerData')?.params).toMatchObject({ RelatedInvoiceNum: '0120260012340000089' });
  });

  it('leaves a timed-out close for journal reconciliation and never performs a fake status query or resend', async () => {
    resetG03State();
    g03State.closeTimeouts = 1;
    const configId = await createG03Config(true);
    const sale = await sell(configId);
    await runTimsJobs();
    await runTimsJobs();
    const persisted = (await tenant.client.get(`/sales/${sale._id}`)).body.data.tims;
    expect(persisted).toMatchObject({ status: 'requires_reconciliation' });
    expect(g03State.calls.filter((call) => call.name === 'OpenReceipt')).toHaveLength(1);
    expect(g03State.calls.some((call) => /ReadInvoiceByTraderNo|ReadLastReceiptInfo|ReadInvoiceByTraderNum/.test(call.name))).toBe(false);
    expect(g03State.calls.filter((call) => call.name === 'CloseReceipt')).toHaveLength(1);
  });

  it('does not cancel an existing or uncertain open receipt and requires journal reconciliation', async () => {
    resetG03State();
    g03State.initiallyOpen = true;
    const configId = await createG03Config(true);
    const sale = await sell(configId);
    await runTimsJobs();
    await runTimsJobs();
    const names = g03State.calls.map((call) => call.name);
    expect(names).not.toContain('CancelReceipt');
    expect(names).not.toContain('OpenReceipt');
    expect((await tenant.client.get(`/sales/${sale._id}`)).body.data.tims).toMatchObject({ status: 'requires_reconciliation' });
    const log = await runInTenant(new Types.ObjectId(String(tenant.tenant.id ?? tenant.tenant._id)), () => FiscalTransaction.find({ docId: sale._id }).sort({ at: 1 }).lean());
    expect(log.some((row) => row.outcome === 'requires_reconciliation')).toBe(true);
  });

  it('uses the product VAT percentage for G03 class selection without a KRA-to-G03 map', async () => {
    resetG03State();
    const client = new TremolZfpClient({ url: g03Url, cuSerial: g03State.serial });
    const line = item('A', 16);
    await client.signG03Invoice(invoice({
      items: [line],
      totals: { taxable: line.total - line.taxAmount, tax: line.taxAmount, total: line.total, byTax: [{ code: 'A', rate: 16, taxable: line.total - line.taxAmount, tax: line.taxAmount }] },
    }));
    expect(g03State.calls.find((call) => call.name === 'SellPLUfromExtDB_HS')?.params.HSCode).toBe('3004.10.00');
    expect(g03State.calls.filter((call) => call.name === 'CloseReceipt')).toHaveLength(1);
  });

  it('blocks before OpenReceipt when the product percentage differs from the fixed TSL class rate', async () => {
    resetG03State();
    g03State.vatRates = { A: 0, B: 8, C: 0, D: 0, E: 0 };
    const client = new TremolZfpClient({ url: g03Url, cuSerial: g03State.serial });
    await expect(client.signG03Invoice(invoice())).rejects.toThrow(/connected CU has class A set to 0%/i);
    expect(g03State.calls.map((call) => call.name)).not.toContain('OpenReceipt');
  });

  it('cancels and confirms cancellation only for the receipt opened by this request after a known line rejection', async () => {
    resetG03State();
    g03State.rejectSell = true;
    const client = new TremolZfpClient({ url: g03Url, cuSerial: g03State.serial });
    await expect(client.signG03Invoice(invoice())).rejects.toThrow(/test item rejected/);
    expect(g03State.calls.map((call) => call.name)).toContain('CancelReceipt');
    expect(g03State.isOpen).toBe(false);
    expect(g03State.calls.filter((call) => call.name === 'CloseReceipt')).toHaveLength(0);
  });

  it('requires the original CU number for a credit note and maps the documented missing-Z status bytes', async () => {
    resetG03State();
    const client = new TremolZfpClient({ url: g03Url, cuSerial: g03State.serial });
    await expect(client.signG03Invoice(invoice({ type: 'credit_note', relevantInvoiceNumber: '' }))).rejects.toMatchObject({ body: { code: 'REJECTED_INVALID_ORIGINAL_INVOICE' } });
    expect(g03State.calls).toHaveLength(0);
    g03State.zReportRequired = true;
    await expect(client.signG03Invoice(invoice())).rejects.toMatchObject({ body: { code: 'BLOCKED_Z_REPORT_REQUIRED' } });
    expect(g03State.calls.some((call) => call.name === 'OpenReceipt')).toBe(true);
    expect(mapTremolG03Error('', '', { ste1: '3B', ste2: '30' }).domainCode).toBe('BLOCKED_Z_REPORT_REQUIRED');
  });

  it('runs read-only X totals and the zeroing DailyReport under the device lease', async () => {
    resetG03State();
    const configId = await createG03Config(true);
    const x = await tenant.client.post('/tims/reports/x', { configId });
    const z = await tenant.client.post('/tims/reports/Z', { configId });
    expect(x.body.data).toMatchObject({ type: 'X' });
    expect(z.body.data).toMatchObject({ type: 'Z' });
    expect(g03State.calls.map((call) => call.name)).toContain('ReadEODAmounts');
    expect(g03State.calls.map((call) => call.name)).toContain('DailyReport');
    expect(g03State.calls.some((call) => /PrintXReport|PrintZReport/.test(call.name))).toBe(false);
    const rows = await runInTenant(new Types.ObjectId(String(tenant.tenant.id ?? tenant.tenant._id)), () => FiscalTransaction.find({ configId }).lean());
    expect(rows.filter((row) => row.operation === 'report')).toHaveLength(2);
  });
});
