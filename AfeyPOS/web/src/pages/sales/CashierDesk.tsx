import { type PriceListKey } from '@afeypos/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, newRequestId } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useLocations } from '../../lib/hooks';
import { dateTime, money } from '../../lib/format';
import { getWorkstation } from '../../lib/workstation';
import { Button, EmptyState, Loading, PageHeader, useToast } from '../../components/ui';
import { Icon } from '../../components/icons';
import { PaymentModal, ReceiptModal, type Cart } from '../POS';

interface CashierOrder {
  _id: string;
  number: string;
  customerId?: string;
  customerName?: string;
  branchId: string;
  warehouseId: string;
  priceList: PriceListKey;
  couponCode?: string;
  lines: { productId: string; sku?: string; name?: string; unitCode: string; unitFactor?: number; qty: number; unitPriceCents: number; discountCents?: number; serials?: string[]; prescriptionRef?: string; taxRateBp?: number; allowFractional?: boolean; trackSerials?: boolean; trackBatches?: boolean; requiresPrescription?: boolean; ageRestricted?: boolean; minAge?: number }[];
  cartDiscountCents?: number;
  totalCents: number;
  createdAt: string;
}

export function CashierDeskPage() {
  const { me } = useAuth();
  const locations = useLocations();
  const toast = useToast();
  const qc = useQueryClient();
  const tillId = getWorkstation().tillId;
  const shift = useQuery({ queryKey: ['shift', tillId], queryFn: () => api<{ data: any }>('/shifts/current', { query: { tillId } }).then((r) => r.data), enabled: Boolean(tillId) });
  const [paymentCart, setPaymentCart] = useState<Cart | null>(null);
  const [paymentTotal, setPaymentTotal] = useState(0);
  const [receiptSale, setReceiptSale] = useState<any>(null);
  const pricingRules = me?.tenant.checkoutRules?.pricing;
  const enabled = Boolean(pricingRules?.cashierDeskAtTill || (pricingRules?.wholesaleAtTill && pricingRules.cashierDeskAtWholesale && me?.capabilities.priceLists.includes('wholesale')));
  const orders = useQuery({
    queryKey: ['cashier-orders'],
    queryFn: () => api<{ data: CashierOrder[] }>('/cashier-orders').then((r) => r.data),
    enabled,
    refetchInterval: 15_000,
  });

  const takePayment = (order: CashierOrder) => {
    const till = locations.data?.tills.find((t) => t._id === tillId && t.active);
    if (!till) {
      toast.info('Choose an active till on this computer before taking payment');
      return;
    }
    if (till.branchId !== order.branchId || till.warehouseId !== order.warehouseId) {
      toast.info('This order must be paid at a till in the same branch and stock location');
      return;
    }
    try {
      const key = `afey.carts.${till._id}`;
      const carts = JSON.parse(localStorage.getItem(key) ?? '[]');
      if (!Array.isArray(carts)) throw new Error('The saved checkout carts could not be read');
      const saved = carts.find((c: any) => c?.cashierDeskOrder && c.salesDocumentId === order._id);
      const cart: Cart = {
        id: saved?.id ?? newRequestId(), label: order.number,
        lines: order.lines.map((line) => ({
          key: newRequestId(),
          product: {
            _id: line.productId, name: line.name ?? 'Item', sku: line.sku ?? '', baseUnit: line.unitCode ?? 'unit',
            units: [{ code: line.unitCode ?? 'unit', name: line.unitCode ?? 'unit', factor: line.unitFactor ?? 1 }],
            prices: { [order.priceList]: line.unitPriceCents }, taxRateBp: line.taxRateBp ?? 0,
            trackSerials: Boolean(line.trackSerials), trackBatches: Boolean(line.trackBatches), allowFractional: Boolean(line.allowFractional),
            requiresPrescription: Boolean(line.requiresPrescription), ageRestricted: Boolean(line.ageRestricted), minAge: line.minAge,
          },
          unitCode: line.unitCode, qty: line.qty, unitPriceCents: line.unitPriceCents, quotedCents: line.unitPriceCents,
          discountCents: line.discountCents ?? 0, serials: line.serials ?? [], prescriptionRef: line.prescriptionRef,
        })),
        customer: order.customerId ? { _id: order.customerId, name: order.customerName ?? 'Customer' } : null,
        priceList: order.priceList, cartDiscountCents: order.cartDiscountCents ?? 0, couponCode: order.couponCode ?? '', ageVerified: false,
        salesDocumentId: order._id, cashierDeskOrder: true, checkout: saved?.checkout,
      };
      localStorage.setItem(key, JSON.stringify(saved ? carts.map((c: any) => c?.id === saved.id ? cart : c) : [...carts, cart]));
      setPaymentCart(cart);
      setPaymentTotal(order.totalCents);
    } catch (error) {
      toast.error(error);
    }
  };

  const keepPayment = (checkout: Cart['checkout']) => {
    setPaymentCart((cart) => cart ? { ...cart, checkout } : cart);
    const till = locations.data?.tills.find((t) => t._id === tillId);
    if (!till || !paymentCart) return;
    try {
      const key = `afey.carts.${till._id}`;
      const carts = JSON.parse(localStorage.getItem(key) ?? '[]');
      if (Array.isArray(carts)) localStorage.setItem(key, JSON.stringify(carts.map((c: any) => c?.id === paymentCart.id ? { ...c, checkout } : c)));
    } catch { /* the current payment remains available in this panel */ }
  };

  const paymentDone = (sale: any) => {
    const till = locations.data?.tills.find((t) => t._id === tillId);
    if (till && paymentCart) {
      try {
        const key = `afey.carts.${till._id}`;
        const carts = JSON.parse(localStorage.getItem(key) ?? '[]');
        if (Array.isArray(carts)) localStorage.setItem(key, JSON.stringify(carts.filter((c: any) => c?.id !== paymentCart.id)));
      } catch { /* completed order is already recorded by the server */ }
    }
    setPaymentCart(null);
    setReceiptSale(sale);
    void qc.invalidateQueries({ queryKey: ['cashier-orders'] });
    void qc.invalidateQueries({ queryKey: ['shift', tillId] });
  };

  if (!enabled) return <EmptyState title="Cashier desk is turned off" icon="lock">Enable the cashier desk in Settings → Checkout rules.</EmptyState>;
  if (orders.isLoading || locations.isLoading) return <Loading />;

  return <div>
    <PageHeader title="Cashier desk" subtitle="Orders waiting for payment. Take payment here at the cashier desk."
      actions={<Button variant="secondary" loading={orders.isFetching} onClick={() => void qc.invalidateQueries({ queryKey: ['cashier-orders'] })}><Icon name="refresh" className="h-4 w-4" />Refresh</Button>} />
    {orders.error && <div className="mb-3 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">Could not load cashier orders. Refresh the page to try again.</div>}
    {!orders.data?.length ? <EmptyState title="No orders waiting" icon="check">Orders sent to the cashier desk will appear here.</EmptyState> :
      <div className="grid gap-3">
        {orders.data.map((order) => <article key={order._id} className="card flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2"><h2 className="font-bold">{order.customerName || 'Customer'}</h2><span className="rounded bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-800">{order.number}</span></div>
            <p className="mt-1 text-xs text-ink-500">{dateTime(order.createdAt)} · {order.lines.length} item{order.lines.length === 1 ? '' : 's'}</p>
            <p className="mt-1 truncate text-xs text-ink-500">{order.lines.map((line) => `${line.qty} × ${line.name ?? 'Item'}`).join(', ')}</p>
          </div>
          <div className="flex shrink-0 items-center justify-between gap-4 sm:justify-end">
            <span className="text-lg font-black tabular-nums">{money(order.totalCents)}</span>
            <Button onClick={() => takePayment(order)}><Icon name="wallet" className="h-4 w-4" />Take payment</Button>
          </div>
        </article>)}
      </div>}
    {paymentCart && tillId && <PaymentModal cart={paymentCart} total={paymentTotal} till={{ _id: tillId }} shift={shift.data} onClose={() => setPaymentCart(null)} onDone={paymentDone} onKeep={keepPayment} />}
    {receiptSale && tillId && <ReceiptModal sale={receiptSale} tillId={tillId} onClose={() => setReceiptSale(null)} />}
  </div>;
}
