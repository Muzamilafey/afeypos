import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupApp, teardown, registerTenant, type Ctx } from './helpers.js';

let ctx: Ctx;
let t: Awaited<ReturnType<typeof registerTenant>>;
beforeAll(async () => {
  ctx = await setupApp();
  t = await registerTenant(ctx.api, 'editshop', 'supermarket');
});
afterAll(teardown);

describe('editing an imported product', () => {
  it('a short barcode from the import (e.g. "67") does not block saving it again', async () => {
    const imp = await t.client.post('/products-import', { commit: true, rows: [{ name: 'nyanya', sku: '67', retail: '100', baseUnit: 'kg', category: 'Fresh produce', brand: 'n/a', barcode: '67', reorderLevel: '100' }] });
    expect(imp.status).toBe(200);
    const id = (await t.client.get('/products?q=nyanya')).body.data[0]._id;
    const p = (await t.client.get(`/products/${id}`)).body.data;
    // What the product page sends back: the product as loaded, with its edits.
    const r = await t.client.put(`/products/${id}`, { ...p, name: 'Nyanya (tomatoes)', categoryId: p.categoryId || null, brandId: p.brandId || null, plu: p.plu || null });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ name: 'Nyanya (tomatoes)', barcodes: [{ code: '67' }] });
  });

  it('updates selected buying, selling, and optional wholesale prices independently', async () => {
    const created = await t.client.post('/products', {
      name: 'Price edit test', sku: 'PRICE-EDIT-1', type: 'stock', baseUnit: 'pc', costCents: 5000,
      prices: { retail: 7000, wholesale: 6000 },
    });
    expect(created.status).toBe(201);
    const id = created.body.data._id;

    const retail = await t.client.patch(`/products/${id}/prices`, { prices: { retail: 8000 } });
    expect(retail.status).toBe(200);
    expect(retail.body.data).toMatchObject({ costCents: 5000, prices: { retail: 8000, wholesale: 6000 } });

    const cost = await t.client.patch(`/products/${id}/prices`, { costCents: 5500 });
    expect(cost.status).toBe(200);
    expect(cost.body.data).toMatchObject({ costCents: 5500, prices: { retail: 8000, wholesale: 6000 } });

    const wholesale = await t.client.patch(`/products/${id}/prices`, { prices: { wholesale: null } });
    expect(wholesale.status).toBe(200);
    expect(wholesale.body.data).toMatchObject({ costCents: 5500, prices: { retail: 8000 } });
  });
});
