import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { setupApp, teardown, registerTenant, createProduct, openShift, rid, type Ctx } from './helpers.js';
import { drainJobs } from '../src/jobs/queue.js';
import { Job, Tenant } from '../src/models/index.js';
import { runAsPlatform } from '../src/lib/context.js';

type Client = Awaited<ReturnType<typeof registerTenant>>['client'];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let ctx: Ctx;
let pos: Client;
let tillId: string;
let warehouseId: string;
let tenantId: string;

async function runJobs() {
  await runAsPlatform(() => Job.updateMany({ status: 'queued' }, { $set: { runAt: new Date(0) } }));
  await drainJobs();
}

beforeAll(async () => {
  ctx = await setupApp();
  const business = await registerTenant(ctx.api, 'digitax-flow', 'supermarket');
  pos = business.client;
  tenantId = business.tenant.id;
  tillId = business.locations.tills[0]._id;
  warehouseId = business.locations.warehouses[0]._id;
  await openShift(pos, tillId);
});
afterAll(teardown);

describe('DigiTax AfeyPOS flow (mocked API)', () => {
  it('tests a business, maps an item, reconciles an uncertain sale without a second POST, and signs its credit note', async () => {
    let remoteItem: Record<string, any> | null = null;
    let acceptedSale: Record<string, any> | null = null;
    let salePosts = 0;
    let creditNotePosts = 0;
    const calls: { url: string; method: string; apiKey: string | undefined }[] = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = String(init?.method ?? 'GET').toUpperCase();
      const headers = init?.headers as Record<string, string> | undefined;
      calls.push({ url: url.toString(), method, apiKey: headers?.['X-API-Key'] });

      if (url.pathname.endsWith('/etims-info')) return json({ data: { business_id: 'business-7', tax_pin: 'P051234567X', branch_office_id: '00', branch_office_name: 'Main branch' } });
      if (url.pathname.endsWith('/branches')) return json({ data: [{ id: '00', name: 'Main branch' }] });
      if (url.pathname.endsWith('/items') && method === 'GET') return json({ data: [] });
      if (url.pathname.endsWith('/items') && method === 'POST') {
        const body = JSON.parse(String(init?.body));
        remoteItem = { id: 'digitax-item-1', status: 'COMPLETED', etims_item_code: 'KRA-ITEM-1', ...body };
        return json({ data: remoteItem });
      }
      if (url.pathname.endsWith('/items/digitax-item-1') && method === 'GET') return json({ data: remoteItem });
      if (url.pathname.endsWith('/sales') && method === 'POST') {
        salePosts += 1;
        const body = JSON.parse(String(init?.body));
        acceptedSale = { id: 'digitax-sale-1', status: 'COMPLETED', invoice_number: 'KRA-INV-1', receipt_number: 1, serial_number: 'DGT-001', receipt_signature: 'KRA-SIGN-1', internal_data: 'KRA-INTERNAL-1', etims_url: 'https://kra.example/receipt/1', trader_invoice_number: body.trader_invoice_number };
        // Simulate DigiTax accepting the invoice while AfeyPOS loses the HTTP response.
        throw new TypeError('socket reset after remote acceptance');
      }
      if (url.pathname.endsWith('/sales') && method === 'GET') return json({ data: acceptedSale ? [acceptedSale] : [] });
      if (url.pathname.endsWith('/reverse-credit-notes') && method === 'POST') {
        creditNotePosts += 1;
        const body = JSON.parse(String(init?.body));
        return json({ data: { id: 'digitax-credit-1', status: 'COMPLETED', invoice_number: 'KRA-CN-1', receipt_number: 2, serial_number: 'DGT-001', receipt_signature: 'KRA-CN-SIGN', internal_data: 'KRA-CN-INTERNAL', etims_url: 'https://kra.example/receipt/cn-1', trader_invoice_number: body.trader_invoice_number } });
      }
      throw new Error(`Unexpected DigiTax test request: ${method} ${url}`);
    });

    let configId = '';
    try {
      const configured = await pos.post('/settings/integrations', {
        kind: 'etims', provider: 'digitax', name: 'DigiTax test', environment: 'sandbox',
        settings: { tin: 'P051234567X' }, secrets: { apiKey: 'sandbox-test-key' }, tillIds: [tillId],
      });
      expect(configured.status).toBe(201);
      configId = configured.body.data.id;
      const tested = await pos.post(`/settings/integrations/${configId}/test`, {});
      expect(tested.status).toBe(200);
      expect(tested.body.data.message).toContain('P051234567X');
      const device = (await pos.get(`/etims/devices?tillId=${tillId}`)).body.data.find((d: any) => d.id === configId);
      expect(device).toMatchObject({ mode: 'digitax', initialised: true });

      const product = await createProduct(pos, {
        name: 'DigiTax Tea', sku: 'DIGITAX-TEA', prices: { retail: 23200 }, taxRateBp: 1600,
        etims: { itemClsCd: '5059690800', digitaxItemClassCode: '50596908', itemTyCd: '2', pkgUnitCd: 'NT', qtyUnitCd: 'U', originNationCd: 'KE' },
        openingStock: [{ warehouseId, qty: 10 }],
      });
      await runJobs();
      const registeredProduct = await pos.get(`/products/${product._id}`);
      expect(remoteItem, `DigiTax item registration error: ${registeredProduct.body.data.etims?.error ?? 'none'}`).toMatchObject({ id: 'digitax-item-1', status: 'COMPLETED', item_bar_code: String(product._id), etims_item_code: 'KRA-ITEM-1' });

      const saleResponse = await pos.post('/sales', {
        clientRequestId: rid(), tillId, etimsConfigId: configId, lines: [{ productId: product._id, qty: 1 }],
        payments: [{ method: 'cash', amountCents: 23200, tenderedCents: 23200 }],
      });
      expect(saleResponse.status).toBe(201);
      const saleId = saleResponse.body.data._id;
      await runJobs();
      expect((await pos.get(`/sales/${saleId}`)).body.data.etims).toMatchObject({ status: 'awaiting_confirmation', digitaxStatus: 'UNKNOWN', traderInvoiceNumber: expect.stringMatching(/^AF-S-/) });
      const pendingReceipt = await pos.get(`/sales/${saleId}/receipt?format=text`);
      expect(pendingReceipt.text).not.toContain('DIGITAX eTIMS PENDING');
      expect(pendingReceipt.text).not.toContain('NOT A KRA CONFIRMED TAX INVOICE');
      const tenantDoc = await runAsPlatform(() => Tenant.findById(tenantId).lean());
      const callback = await ctx.api.post(`/api/v1/hooks/etims/digitax/${tenantId}/${tenantDoc!.callbackToken}/${configId}`).set('Host', 'afeypos.test').send({ event: 'sale.sync', data: { trader_invoice_number: saleResponse.body.data.etims?.traderInvoiceNumber ?? `AF-S-${saleId}`, status: 'COMPLETED', invoice_number: 'CALLBACK-MUST-NOT-BE-TRUSTED' } });
      expect(callback.status).toBe(202);
      await runJobs();
      const sale = (await pos.get(`/sales/${saleId}`)).body.data;
      expect(sale.etims).toMatchObject({ status: 'signed', digitaxStatus: 'COMPLETED', digitaxInvoiceNo: 'KRA-INV-1', rcptSign: 'KRA-SIGN-1', intrlData: 'KRA-INTERNAL-1', qrUrl: 'https://kra.example/receipt/1' });
      const fiscalSearch = (await pos.get(`/fiscal/transactions?q=${sale.etims.traderInvoiceNumber}`)).body.data;
      expect(fiscalSearch).toHaveLength(1);
      expect(fiscalSearch[0].etims.digitaxInvoiceNo).toBe('KRA-INV-1');
      expect(salePosts).toBe(1);
      const signedReceipt = await pos.get(`/sales/${saleId}/receipt?format=text`);
      expect(signedReceipt.text).toContain('CU INFO');
      expect(signedReceipt.text).toContain('Invoice No.');
      expect(signedReceipt.text).toContain('KRA-INV-1');
      expect(signedReceipt.text).toContain('KRA-SIGN-1');

      const returned = await pos.post(`/sales/${saleId}/returns`, {
        clientRequestId: rid(), tillId, reason: 'Damaged pack', refundMethod: 'cash',
        lines: [{ lineId: sale.lines[0]._id, qty: 1 }],
      });
      expect(returned.status).toBe(201);
      await runJobs();
      const credit = (await pos.get(`/returns/${returned.body.data._id}`));
      expect(credit.status).toBe(200);
      expect(credit.body.data.etims).toMatchObject({ status: 'signed', digitaxStatus: 'COMPLETED', digitaxInvoiceNo: 'KRA-CN-1' });
      expect(creditNotePosts).toBe(1);
      const creditPost = calls.find((x) => x.url.endsWith('/reverse-credit-notes') && x.method === 'POST')!;
      expect(creditPost.apiKey).toBe('sandbox-test-key');
      expect(calls.every((x) => x.apiKey === 'sandbox-test-key')).toBe(true);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('keeps sales made while the DigiTax integration is off out of the job queue, then submits on re-enable', async () => {
    let salePosts = 0;
    let remoteItem: Record<string, any> | null = null;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = String(init?.method ?? 'GET').toUpperCase();
      if (url.pathname.endsWith('/etims-info')) return json({ data: { business_id: 'business-resume', tax_pin: 'P051234567X', branch_office_id: '00' } });
      if (url.pathname.endsWith('/branches')) return json({ data: [{ id: '00', name: 'Main branch' }] });
      if (url.pathname.endsWith('/items') && method === 'GET') return json({ data: [] });
      if (url.pathname.endsWith('/items') && method === 'POST') {
        remoteItem = { id: 'resume-item-1', status: 'COMPLETED', etims_item_code: 'KRA-RESUME-1', ...JSON.parse(String(init?.body)) };
        return json({ data: remoteItem });
      }
      if (url.pathname.endsWith('/items/resume-item-1') && method === 'GET') return json({ data: remoteItem });
      if (url.pathname.endsWith('/sales') && method === 'POST') {
        salePosts += 1;
        const body = JSON.parse(String(init?.body));
        return json({ data: { id: 'resume-sale-1', status: 'COMPLETED', invoice_number: 'KRA-RESUME-1', receipt_number: 12, serial_number: 'DGT-RESUME', receipt_signature: 'KRA-RESUME-SIGN', internal_data: 'KRA-RESUME-DATA', etims_url: 'https://kra.example/resume', trader_invoice_number: body.trader_invoice_number } });
      }
      throw new Error(`Unexpected DigiTax resume request: ${method} ${url}`);
    });

    try {
      const configured = await pos.post('/settings/integrations', {
        kind: 'etims', provider: 'digitax', name: 'DigiTax pause/resume', environment: 'sandbox',
        settings: { tin: 'P051234567X' }, secrets: { apiKey: 'sandbox-resume-key' }, tillIds: [tillId],
      });
      expect(configured.status).toBe(201);
      const configId = configured.body.data.id;
      expect((await pos.post(`/settings/integrations/${configId}/test`, {})).status).toBe(200);
      const product = await createProduct(pos, {
        name: 'DigiTax Resume Tea', sku: 'DIGITAX-RESUME-TEA', prices: { retail: 23200 }, taxRateBp: 1600,
        etims: { itemClsCd: '5059690800', digitaxItemClassCode: '50596908', itemTyCd: '2', pkgUnitCd: 'NT', qtyUnitCd: 'U', originNationCd: 'KE' },
        openingStock: [{ warehouseId, qty: 10 }],
      });
      await runJobs();
      expect(remoteItem).toMatchObject({ id: 'resume-item-1', status: 'COMPLETED' });

      expect((await pos.patch(`/settings/integrations/${configId}`, { enabled: false })).status).toBe(200);
      const saleResponse = await pos.post('/sales', {
        clientRequestId: rid(), tillId, etimsConfigId: configId, lines: [{ productId: product._id, qty: 1 }],
        payments: [{ method: 'cash', amountCents: 23200, tenderedCents: 23200 }],
      });
      const saleId = saleResponse.body.data._id;
      expect((await pos.get(`/sales/${saleId}`)).body.data.etims).toMatchObject({ status: 'pending', configId, queuedWithoutService: true });
      expect((await pos.get(`/sales/${saleId}`)).body.data.etims.invcNo).toBeUndefined();
      const queuedJobs = await runAsPlatform(() => Job.countDocuments({ tenantId, type: 'etims.submit', 'payload.id': String(saleId), status: { $in: ['queued', 'running'] } }));
      expect(queuedJobs).toBe(0);
      expect(salePosts).toBe(0);

      expect((await pos.patch(`/settings/integrations/${configId}`, { enabled: true })).status).toBe(200);
      await runJobs();
      expect((await pos.get(`/sales/${saleId}`)).body.data.etims).toMatchObject({ status: 'signed', configId, digitaxStatus: 'COMPLETED', digitaxInvoiceNo: 'KRA-RESUME-1' });
      expect(salePosts).toBe(1);
    } finally {
      fetchMock.mockRestore();
    }
  });
});
