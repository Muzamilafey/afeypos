import { Router } from 'express';
import { Types } from 'mongoose';
import { IntegrationConfig, Product, Sale, SaleReturn, Tenant } from '../../models/index.js';
import { safeEqual } from '../../lib/crypto.js';
import { runInTenant } from '../../lib/context.js';
import { enqueue } from '../../jobs/queue.js';

export const digitaxCallbackRoutes = Router();

digitaxCallbackRoutes.post('/digitax/:tenantId/:token/:configId', async (req, res) => {
  const { tenantId, token, configId } = req.params;
  if (!/^[a-f0-9]{24}$/i.test(tenantId) || !/^[a-f0-9]{24}$/i.test(configId)) return void res.status(404).json({ error: 'not found' });
  const tenant = await Tenant.findById(tenantId, { callbackToken: 1 }).lean();
  if (!tenant || !safeEqual(String(tenant.callbackToken ?? ''), String(token ?? ''))) return void res.status(404).json({ error: 'not found' });
  const event = String(req.body?.event ?? '');
  const data = req.body?.data ?? {};
  if (!['item.sync', 'sale.sync'].includes(event)) return void res.status(202).json({ accepted: true, ignored: true });

  await runInTenant(new Types.ObjectId(tenantId), async () => {
    const cfg = await IntegrationConfig.findOne({ _id: new Types.ObjectId(configId), kind: 'etims', provider: 'digitax' }).lean();
    if (!cfg) return;
    if (event === 'item.sync') {
      const itemId = String(data.id ?? data.item_id ?? '');
      const localBarcode = String(data.item_bar_code ?? req.query.productId ?? '');
      const product = localBarcode && Types.ObjectId.isValid(localBarcode)
        ? await Product.findById(localBarcode, { _id: 1 }).lean()
        : itemId ? await Product.findOne({ etims: { $exists: true }, 'etims.digitaxItems': { $elemMatch: { configId: cfg._id, itemId } } }, { _id: 1 }).lean() : null;
      if (product) await enqueue('etims.item', { productId: String(product._id) }, { maxAttempts: 30, dedupeKey: `etims:item:${product._id}:digitax-callback` });
      return;
    }
    const traderInvoiceNumber = String(data.trader_invoice_number ?? '');
    if (!traderInvoiceNumber) return;
    const sale: any = await Sale.findOne({ 'etims.configId': cfg._id, 'etims.traderInvoiceNumber': traderInvoiceNumber }, { _id: 1 }).lean();
    if (sale) {
      await enqueue('etims.submit', { kind: 'sale', id: String(sale._id) }, { maxAttempts: 60, dedupeKey: `etims:sale:${sale._id}:digitax-callback` });
      return;
    }
    const ret: any = await SaleReturn.findOne({ 'etims.configId': cfg._id, 'etims.traderInvoiceNumber': traderInvoiceNumber }, { _id: 1 }).lean();
    if (ret) await enqueue('etims.submit', { kind: 'return', id: String(ret._id) }, { maxAttempts: 60, dedupeKey: `etims:return:${ret._id}:digitax-callback` });
  });
  res.status(202).json({ accepted: true });
});