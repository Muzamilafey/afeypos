import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupApp, teardown, registerTenant, createProduct, openShift, rid, type Ctx } from './helpers.js';
import { drainJobs } from '../src/jobs/queue.js';
import { Job } from '../src/models/index.js';
import { runAsPlatform } from '../src/lib/context.js';
import { MockEtimsGateway, etimsDate } from '../src/integrations/etims/client.js';
import { taxType } from '../src/modules/etims/service.js';

let ctx: Ctx;
let t: Awaited<ReturnType<typeof registerTenant>>;
let till: string;
let wh: string;
let cfgId: string;

const runJobs = async () => {
  await runAsPlatform(() => Job.updateMany({ status: 'queued' }, { $set: { runAt: new Date(0) } }));
  await drainJobs();
};

beforeAll(async () => {
  ctx = await setupApp();
  t = await registerTenant(ctx.api, 'kra', 'supermarket');
  till = t.locations.tills[0]._id;
  wh = t.locations.warehouses[0]._id;
  await openShift(t.client, till);
});
afterAll(teardown);

describe('eTIMS helpers', () => {
  it('maps VAT rates to KRA tax types and formats EAT dates', () => {
    expect(taxType(1600)).toBe('B');
    expect(taxType(800)).toBe('E');
    expect(taxType(0)).toBe('C');
    expect(taxType(0, 'A')).toBe('A');
    expect(etimsDate(new Date('2026-10-25T09:05:07Z'))).toBe('20261025120507');
    expect(etimsDate(new Date('2026-10-25T22:00:00Z'), false)).toBe('20261026');
  });
});

describe('eTIMS device setup', () => {
  it('validates the configuration and initialises the device', async () => {
    const c = await t.client.post('/settings/integrations', { kind: 'etims', provider: 'mock', name: 'eTIMS simulator', settings: { tin: 'bad', bhfId: '00' } });
    expect(c.status).toBe(201);
    expect(c.body.data.settings).toEqual({});
    expect((await t.client.post('/settings/integrations', { kind: 'etims', provider: 'vscu', name: 'VSCU', settings: { tin: 'P051234567X', bhfId: '00' } })).status).toBe(400);
    const vscu = await t.client.post('/settings/integrations', { kind: 'etims', provider: 'vscu', name: 'VSCU', settings: { tin: 'P051234567X', bhfId: '00', dvcSrlNo: 'DVC-VSCU', baseUrl: 'http://192.168.1.20:8088' } });
    expect(vscu.status).toBe(201);
    const duplicateVscu = await t.client.post('/settings/integrations', { kind: 'etims', provider: 'vscu', name: 'Duplicate VSCU', settings: { tin: 'p051234567x', bhfId: '00', dvcSrlNo: 'dvc-vscu', baseUrl: 'http://192.168.1.21:8088' } });
    expect(duplicateVscu.status).toBe(409);
    await t.client.patch(`/settings/integrations/${vscu.body.data.id}`, { enabled: false });
    cfgId = c.body.data.id;
    const beforeInit = await t.client.post(`/settings/integrations/${cfgId}/test`, {});
    expect(beforeInit.body.data.ok).toBe(true);
    expect(beforeInit.body.data.message).toContain('never contacts a fiscal device or KRA');
    const accidentalCredentials = await t.client.patch(`/settings/integrations/${cfgId}`, { settings: { tin: 'P051234567X', bhfId: '00' }, secrets: { cmcKey: 'must-not-persist' } });
    expect(accidentalCredentials.status).toBe(200);
    const simulatorConfig = (await t.client.get('/settings/integrations')).body.data.find((x: any) => x.id === cfgId);
    expect(simulatorConfig.settings).toEqual({});
    expect(simulatorConfig.secretsSet).toEqual([]);
    const init = await t.client.post(`/settings/integrations/${cfgId}/etims/initialize`, {});
    expect(init.body.data).toMatchObject({ sdcId: 'KRACU0100000001', mrcNo: 'WIS00000001' });
    expect((await t.client.post(`/settings/integrations/${cfgId}/etims/initialize`, {})).status).toBe(409);
    const identityChange = await t.client.patch(`/settings/integrations/${cfgId}`, { settings: { tin: 'P051234567X', bhfId: '01' } });
    expect(identityChange.status).toBe(409);
    expect((await t.client.post(`/settings/integrations/${cfgId}/test`, {})).body.data.ok).toBe(true);
    const list = await t.client.get('/settings/integrations');
    expect(list.body.data.find((x: any) => x.id === cfgId).secretsSet).not.toContain('cmcKey');
  });
});

describe('signing sales, credit notes and voids', () => {
  let product: any;
  let saleId: string;

  it('registers products as eTIMS items', async () => {
    product = await createProduct(t.client, { name: 'Sugar 1kg', sku: 'SUGAR1', prices: { retail: 23200 }, taxRateBp: 1600, barcodes: [{ code: '6161100100042', unitCode: 'pc' }], etims: { itemClsCd: '5059690800' }, openingStock: [{ warehouseId: wh, qty: 20 }] });
    await runJobs();
    const item = MockEtimsGateway.items.find((i) => i.itemNm === 'Sugar 1kg')!;
    expect(item).toMatchObject({ itemClsCd: '5059690800', taxTyCd: 'B', qtyUnitCd: 'U', bcd: '6161100100042', dftPrc: 232 });
    expect(item.itemCd).toMatch(/^KE2NTU\d{7}$/);
    const p = (await t.client.get(`/products/${product._id}`)).body.data;
    expect(p.etims.registeredAt).toBeTruthy();
    // Editing the product keeps the registered item code.
    const { _id: _i, tenantId: _t, createdAt: _c, updatedAt: _u, __v: _v, levels: _l, variants: _vs, ...body } = p;
    await t.client.put(`/products/${product._id}`, { ...body, name: 'Sugar 1kg (white)' });
    await runJobs();
    expect((await t.client.get(`/products/${product._id}`)).body.data.etims.itemCd).toBe(item.itemCd);
  });

  it('signs a sale in the local simulator and prints clearly marked simulator details', async () => {
    const r = await t.client.post('/sales', { clientRequestId: rid(), tillId: till, lines: [{ productId: product._id, qty: 2 }], payments: [{ method: 'cash', amountCents: 46400, tenderedCents: 50000 }] });
    expect(r.status).toBe(201);
    saleId = r.body.data._id;
    let s = (await t.client.get(`/sales/${saleId}`)).body.data;
    expect(s.etims).toMatchObject({ status: 'pending', invcNo: 1 });
    await runJobs();
    s = (await t.client.get(`/sales/${saleId}`)).body.data;
    expect(s.etims).toMatchObject({ status: 'signed', rcptSign: 'SIMSIGN000000001', sdcId: 'KRACU0100000001' });
    expect(s.etims.qrUrl).toMatch(/^afeypos-sim:\/\/receipt\?mode=etims-simulator/);
    const sent = MockEtimsGateway.sales.at(-1)!;
    expect(sent).toMatchObject({ rcptTyCd: 'S', invcNo: 1, orgInvcNo: 0, pmtTyCd: '01', trdInvcNo: s.number, taxblAmtB: 464, taxRtB: 16, taxAmtB: 64, totAmt: 464, totItemCnt: 1 });
    expect(sent.itemList[0]).toMatchObject({ qty: 2, prc: 232, splyAmt: 464, taxTyCd: 'B', taxblAmt: 464, taxAmt: 64 });
    const text = await t.client.get(`/sales/${saleId}/receipt?format=text`);
    expect(text.text).toContain('Simulator Invoice No.');
    expect(text.text).toContain('SIMSIGN000000001');
    expect(text.text).toContain('SIMULATION - NOT A KRA RECEIPT');
    const html = await t.client.get(`/sales/${saleId}/receipt?format=html`);
    expect(html.text).toContain('<svg');
    expect(html.text).not.toContain('Scan to verify with KRA');
  });

  it('sends returns as credit notes against the original invoice, and voids as full credit notes', async () => {
    const sale = (await t.client.get(`/sales/${saleId}`)).body.data;
    const ret = await t.client.post(`/sales/${saleId}/returns`, { clientRequestId: rid(), tillId: till, lines: [{ lineId: sale.lines[0]._id, qty: 1 }], refundMethod: 'cash', reason: 'Damaged pack' });
    expect(ret.status).toBe(201);
    await runJobs();
    const note = MockEtimsGateway.sales.at(-1)!;
    expect(note).toMatchObject({ rcptTyCd: 'R', invcNo: 2, orgInvcNo: 1, totAmt: 232, taxAmtB: 32, rfdRsnCd: '06' });

    const s2 = await t.client.post('/sales', { clientRequestId: rid(), tillId: till, lines: [{ productId: product._id, qty: 1 }], payments: [{ method: 'cash', amountCents: 23200 }] });
    await runJobs();
    const v = await t.client.post(`/sales/${s2.body.data._id}/void`, { clientRequestId: rid(), reason: 'Wrong item scanned' });
    expect(v.status).toBe(200);
    await runJobs();
    expect(MockEtimsGateway.sales.at(-1)).toMatchObject({ rcptTyCd: 'R', orgInvcNo: 3, totAmt: 232, rfdRsnCd: '13' });
  });

  it('keeps selling while KRA is unreachable and signs once it is back', async () => {
    MockEtimsGateway.failNext = 2;
    const r = await t.client.post('/sales', { clientRequestId: rid(), tillId: till, lines: [{ productId: product._id, qty: 1 }], payments: [{ method: 'cash', amountCents: 23200 }] });
    expect(r.status).toBe(201);
    await runJobs();
    let s = (await t.client.get(`/sales/${r.body.data._id}`)).body.data;
    expect(s.etims.status).toBe('device_disconnected');
    expect(s.etims.error).toMatch(/Network error/);
    expect((await t.client.get(`/sales/${r.body.data._id}/receipt?format=text`)).text).not.toMatch(/awaiting signature|NOT YET A FISCAL RECEIPT|Reprint this receipt for the signed copy/);
    await runJobs();
    await runJobs();
    s = (await t.client.get(`/sales/${r.body.data._id}`)).body.data;
    expect(s.etims.status).toBe('signed');
    const status = await t.client.get('/etims/status');
    expect(status.body.data.sales.signed).toBeGreaterThanOrEqual(3);
    expect(status.body.data.failed).toHaveLength(0);
  });
});

describe('products excluded from KRA', () => {
  it('leaves "do not send" items off fiscal invoices and skips a sale made only of them', async () => {
    const taxed = await createProduct(t.client, { name: 'Milk 500ml', sku: 'KMILK', prices: { retail: 6000 }, taxRateBp: 1600, etims: { itemClsCd: '5059690800' }, openingStock: [{ warehouseId: wh, qty: 10 }] });
    const excluded = await createProduct(t.client, { name: 'Charity envelope', sku: 'KCHAR', prices: { retail: 5000 }, taxRateBp: 0, etims: { doNotSend: true }, openingStock: [{ warehouseId: wh, qty: 10 }] });
    await runJobs();
    // The excluded product is not registered as a KRA item.
    expect(MockEtimsGateway.items.find((i) => i.itemNm === 'Charity envelope')).toBeUndefined();

    // A sale of only the excluded product reserves no invoice number.
    const onlyExcluded = (await t.client.post('/sales', { clientRequestId: rid(), tillId: till, lines: [{ productId: excluded._id, qty: 1 }], payments: [{ method: 'cash', amountCents: 5000 }] })).body.data;
    expect((await t.client.get(`/sales/${onlyExcluded._id}`)).body.data.etims).toBeFalsy();

    // A mixed sale is fiscalised but the excluded line is left off the invoice sent to KRA.
    const before = MockEtimsGateway.sales.length;
    const mixed = (await t.client.post('/sales', { clientRequestId: rid(), tillId: till, lines: [{ productId: taxed._id, qty: 1 }, { productId: excluded._id, qty: 1 }], payments: [{ method: 'cash', amountCents: 11000 }] })).body.data;
    expect((await t.client.get(`/sales/${mixed._id}`)).body.data.etims.status).toBe('pending');
    await runJobs();
    expect(MockEtimsGateway.sales.length).toBe(before + 1);
    const sent = MockEtimsGateway.sales.at(-1)!;
    expect(sent.totItemCnt).toBe(1);
    expect(sent.itemList.map((i: any) => i.itemNm)).toEqual(['Milk 500ml']);
  });
});

describe('VSCU invoice and receipt counters', () => {
  it('starts after the counters returned during device initialization and keeps receipt numbers independent', async () => {
    const config = await t.client.post('/settings/integrations', {
      kind: 'etims', provider: 'mock', name: 'Counter baseline',
      settings: { tin: 'P051234567X', bhfId: '00', dvcSrlNo: 'COUNTERS' }, tillIds: [till],
    });
    expect(config.status).toBe(201);
    try {
      MockEtimsGateway.initializationCounters = { lastInvcNo: 42, lastSaleInvcNo: 41, lastSaleRcptNo: 8 };
      await t.client.post(`/settings/integrations/${config.body.data.id}/etims/initialize`, {});
      const item = await createProduct(t.client, {
        name: 'Counter test item', sku: 'CNTITEM', prices: { retail: 10000 }, taxRateBp: 1600,
        etims: { itemClsCd: '5059690800' }, openingStock: [{ warehouseId: wh, qty: 5 }],
      });
      await runJobs();
      const created = await t.client.post('/sales', {
        clientRequestId: rid(), tillId: till, etimsConfigId: config.body.data.id,
        lines: [{ productId: item._id, qty: 1 }], payments: [{ method: 'cash', amountCents: 10000 }],
      });
      expect(created.status).toBe(201);
      let sale = (await t.client.get(`/sales/${created.body.data._id}`)).body.data;
      expect(sale.etims).toMatchObject({ status: 'pending', invcNo: 43, rptNo: 9 });
      await runJobs();
      sale = (await t.client.get(`/sales/${created.body.data._id}`)).body.data;
      expect(sale.etims).toMatchObject({ status: 'signed', invcNo: 43, rptNo: 9, rcptNo: 9, simulated: true });
      const submitted = MockEtimsGateway.sales.at(-1)!;
      expect(submitted.invcNo).toBe(43);
      expect(submitted.receipt.rptNo).toBe(9);
    } finally {
      MockEtimsGateway.initializationCounters = {};
      await t.client.patch(`/settings/integrations/${config.body.data.id}`, { enabled: false });
    }
  });
});

describe('choosing the ETR device', () => {
  it('a till lists the devices it may sign with, and the sale is signed by the chosen one', async () => {
    // A second simulated KRA eTIMS device, set up for this till only, comes first for it.
    const second = await t.client.post('/settings/integrations', { kind: 'etims', provider: 'mock', name: 'Counter 2 simulator', tillIds: [till] });
    expect(second.status).toBe(201);
    await t.client.post(`/settings/integrations/${second.body.data.id}/etims/initialize`, {});
    const devices = (await t.client.get(`/etims/devices?tillId=${till}`)).body.data;
    expect(devices.map((d: any) => d.name)).toEqual(['Counter 2 simulator', 'eTIMS simulator']);
    expect(devices[0]).toMatchObject({ isDefault: true, mode: 'simulator', serial: 'KRACU0100000001' });

    // Without a choice the till's own device signs; with one, the device asked for.
    const product = await createProduct(t.client, { name: 'Soda 500ml', sku: 'KSODA', prices: { retail: 10000 }, openingStock: [{ warehouseId: wh, qty: 10 }] });
    const sale = (await t.client.post('/sales', { clientRequestId: rid(), tillId: till, lines: [{ productId: product._id, qty: 1 }], payments: [{ method: 'cash', amountCents: 10000 }] })).body.data;
    expect(String((await t.client.get(`/sales/${sale._id}`)).body.data.etims.configId)).toBe(second.body.data.id);
    const chosen = (await t.client.post('/sales', { clientRequestId: rid(), tillId: till, lines: [{ productId: product._id, qty: 1 }], payments: [{ method: 'cash', amountCents: 10000 }], etimsConfigId: cfgId })).body.data;
    expect(String((await t.client.get(`/sales/${chosen._id}`)).body.data.etims.configId)).toBe(cfgId);
  });
});
