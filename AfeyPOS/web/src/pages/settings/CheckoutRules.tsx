import { useEffect, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { CASHIER_PAGE_OPTIONS, PAYMENT_METHOD_OPTIONS, KENYA_BANKS, type CheckoutRules } from '@afeypos/shared';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { Button, Card, Checkbox, cx, ErrorBox, Field, Input, Loading, MoneyInput, PageHeader, useToast } from '../../components/ui';
import { Icon } from '../../components/icons';

interface Terminal { name: string; bank: string; terminalId: string }

/** On/off row with a title and explanation; the switch is a real checkbox for keyboards and screen readers. */
function Toggle({ label, help, checked, onChange }: { label: string; help?: ReactNode; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex cursor-pointer items-start justify-between gap-4 py-3">
      <span className="min-w-0"><span className="block text-sm font-semibold">{label}</span>{help && <span className="mt-0.5 block text-xs text-ink-500">{help}</span>}</span>
      <span className="relative mt-0.5 inline-flex shrink-0">
        <input type="checkbox" className="peer sr-only" checked={checked} onChange={(e) => onChange(e.target.checked)} aria-label={label} />
        <span className="h-6 w-11 rounded-full bg-ink-200 transition peer-checked:bg-brand-500 peer-focus-visible:ring-2 peer-focus-visible:ring-brand-500 peer-focus-visible:ring-offset-2 dark:bg-ink-700" />
        <span className="absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-white shadow transition peer-checked:translate-x-5" />
      </span>
    </label>
  );
}

const pctInput = (bp: number) => String(bp / 100);
const BANKS = KENYA_BANKS.filter((b) => b !== 'SACCO card' && b !== 'Foreign bank card');

export function CheckoutRulesPage() {
  const toast = useToast();
  const { reload } = useAuth();
  const q = useQuery({ queryKey: ['checkout-rules'], queryFn: () => api<{ data: { rules: CheckoutRules; cardTerminals: Terminal[] } }>('/settings/checkout-rules').then((r) => r.data) });
  const [rules, setRules] = useState<CheckoutRules | null>(null);
  const [terminals, setTerminals] = useState<Terminal[]>([]);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    if (q.data && !rules) { setRules(q.data.rules); setTerminals(q.data.cardTerminals); }
  }, [q.data, rules]);
  if (!rules) return <Loading />;
  const set = <K extends keyof CheckoutRules>(k: K, patch: Partial<CheckoutRules[K]>) => { setRules({ ...rules, [k]: Array.isArray(rules[k]) ? patch : { ...(rules[k] as object), ...patch } } as CheckoutRules); setDirty(true); };
  const save = async () => {
    setBusy(true); setError(null);
    try {
      const r = await api<{ data: { rules: CheckoutRules; cardTerminals: Terminal[] } }>('/settings/checkout-rules', { method: 'PUT', body: { rules, cardTerminals: terminals.filter((t) => t.name.trim()) } });
      setRules(r.data.rules); setTerminals(r.data.cardTerminals); setDirty(false);
      await reload();
      toast.success('Checkout rules saved. Tills use them from the next action.');
    } catch (e) { setError(e); } finally { setBusy(false); }
  };
  const pageOn = (k: string) => rules.cashierPages.includes(k);

  return (
    <div className="max-w-5xl">
      <PageHeader title="Checkout rules" subtitle="Decide what cashiers may do alone. Anything else needs a supervisor on the till: staff card + PIN, fingerprint or email + PIN."
        actions={<Button loading={busy} disabled={!dirty} onClick={save}>{dirty ? 'Save rules' : 'Saved'}</Button>} />
      <ErrorBox error={error} />
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title={<span className="flex items-center gap-2"><Icon name="cart" className="h-4 w-4 text-brand-500" />Items in the sale</span>}>
          <div className="divide-y divide-ink-100 dark:divide-ink-800">
            <Toggle label="Removing an item needs a supervisor" help="Deleting a scanned item asks for a manager card scan. Every removal is recorded in the audit trail either way." checked={rules.items.removeNeedsApproval} onChange={(v) => set('items', { removeNeedsApproval: v })} />
            <Toggle label="Lowering a quantity needs a supervisor" help="Changing 3 to 2 counts as removing an item." checked={rules.items.reduceQtyNeedsApproval} onChange={(v) => set('items', { reduceQtyNeedsApproval: v })} />
            <Toggle label="Clearing the whole sale needs a supervisor" checked={rules.items.clearNeedsApproval} onChange={(v) => set('items', { clearNeedsApproval: v })} />
            <Toggle label="Cashiers may hold and resume sales" checked={rules.items.holdAllowed} onChange={(v) => set('items', { holdAllowed: v })} />
            <div className="py-3">
              <Field label="Most of one item on a sale line" hint="0 = no limit. More needs a supervisor (e.g. stop 50 × sugar by mistake or bulk buying at retail).">
                <Input type="number" min={0} value={rules.items.maxQtyPerLine} onChange={(e) => set('items', { maxQtyPerLine: Math.max(0, Number(e.target.value) || 0) })} />
              </Field>
            </div>
            <div className="py-3">
              <Field label="Lock the till after (minutes without use)" hint="0 = never. The cashier unlocks with their PIN, staff card or password; the sale on screen is kept.">
                <Input type="number" min={0} max={240} value={rules.security.lockAfterMinutes} onChange={(e) => set('security', { lockAfterMinutes: Math.max(0, Math.min(240, Number(e.target.value) || 0)) })} />
              </Field>
            </div>
            <Toggle label="Show products as a grid of pictures at the checkout" help="Supermarket style: the checkout page shows a grid of product pictures to tap. A product with no picture shows the business logo. Off: the usual scan-and-search checkout." checked={rules.display?.productGrid ?? false} onChange={(v) => set('display', { productGrid: v })} />
            <Toggle label="Stock transfers need a manager's approval before dispatch" help="Staff request a transfer; a manager approves it (or dispatches it themselves)." checked={rules.transfers.approvalRequired} onChange={(v) => set('transfers', { approvalRequired: v })} />
          </div>
          <p className="mt-2 text-xs text-ink-500">Supervisors are users with the permission <b>Remove scanned items</b> (Branch manager and above). Change it in <Link className="text-brand-600 hover:underline" to="/settings/roles">Roles &amp; permissions</Link>.</p>
        </Card>

        <Card title={<span className="flex items-center gap-2"><Icon name="percent" className="h-4 w-4 text-violet-500" />Discounts by cashiers</span>}>
          <Toggle label="Cashiers may give discounts" help="Off: every discount needs a supervisor." checked={rules.discounts.allowed} onChange={(v) => set('discounts', { allowed: v })} />
          <div className={cx('mt-2 grid gap-3 sm:grid-cols-3', !rules.discounts.allowed && 'pointer-events-none opacity-50')}>
            <Field label="Max on one item (%)"><Input inputMode="decimal" value={pctInput(rules.discounts.lineLimitBp)} onChange={(e) => set('discounts', { lineLimitBp: Math.round(Math.min(100, Math.max(0, Number(e.target.value) || 0)) * 100) })} /></Field>
            <Field label="Max on the sale (%)"><Input inputMode="decimal" value={pctInput(rules.discounts.saleLimitBp)} onChange={(e) => set('discounts', { saleLimitBp: Math.round(Math.min(100, Math.max(0, Number(e.target.value) || 0)) * 100) })} /></Field>
            <Field label="Max amount per sale" hint="0 = no limit"><MoneyInput value={rules.discounts.maxAmountCents} onChange={(v) => set('discounts', { maxAmountCents: v ?? 0 })} /></Field>
          </div>
          <div className="mt-3 max-w-xs">
            <Field label="Universal hard maximum (%)" hint="Applies to each item and the whole sale. No supervisor can go above it; 0 = no discounts, 100 = full price.">
              <Input inputMode="decimal" value={pctInput(rules.discounts.universalLimitBp)} onChange={(e) => set('discounts', { universalLimitBp: Math.round(Math.min(100, Math.max(0, Number(e.target.value) || 0)) * 100) })} />
            </Field>
          </div>
          <p className="mt-3 text-xs text-ink-500">Above the item, sale or amount limits the till asks for a supervisor (permission <b>Override discount limits</b>). The universal hard maximum is absolute.</p>
        </Card>

        <Card title={<span className="flex items-center gap-2"><Icon name="clock" className="h-4 w-4 text-amber-500" />Shift control</span>}>
          <div className="divide-y divide-ink-100 dark:divide-ink-800">
            <Toggle label="Selling needs an open shift" checked={rules.shifts.required} onChange={(v) => set('shifts', { required: v })} />
            <Toggle label="One open shift per cashier" help="A cashier cannot open a second till before closing the first." checked={rules.shifts.oneOpenShiftPerCashier} onChange={(v) => set('shifts', { oneOpenShiftPerCashier: v })} />
            <Toggle label="Blind cash count" help="Cashiers count the drawer without seeing the expected amount or the difference." checked={rules.shifts.blindClose} onChange={(v) => set('shifts', { blindClose: v })} />
            <Toggle label="Closing a shift needs a supervisor" checked={rules.shifts.closeNeedsApproval} onChange={(v) => set('shifts', { closeNeedsApproval: v })} />
          </div>
          <div className="mt-2 grid gap-3 sm:grid-cols-2">
            <Field label="Minimum opening float"><MoneyInput value={rules.shifts.minOpeningFloatCents} onChange={(v) => set('shifts', { minOpeningFloatCents: v ?? 0 })} /></Field>
            <Field label="Cash pickup above" hint="The till warns to hand over cash. 0 = never"><MoneyInput value={rules.shifts.maxCashInDrawerCents} onChange={(v) => set('shifts', { maxCashInDrawerCents: v ?? 0 })} /></Field>
          </div>
        </Card>

        <Card title={<span className="flex items-center gap-2"><Icon name="wallet" className="h-4 w-4 text-emerald-500" />Payment methods at checkout</span>}>
          <p className="mb-2 text-xs text-ink-500">Only the ticked ways to pay appear on the checkout page, and the server refuses the others. Keep at least one.</p>
          <div className="grid gap-1.5 sm:grid-cols-2" data-testid="payment-methods">
            {PAYMENT_METHOD_OPTIONS.map((p) => {
              const on = rules.paymentMethods.includes(p.key);
              const last = on && rules.paymentMethods.length === 1;
              return (
                <label key={p.key} title={last ? 'At least one way to pay stays on' : undefined} className={cx('flex cursor-pointer items-start gap-2 rounded-md border px-3 py-2 text-sm transition', on ? 'border-brand-300 bg-brand-50/60 dark:border-brand-500/40 dark:bg-brand-500/10' : 'border-ink-200 dark:border-ink-700')}>
                  <input type="checkbox" aria-label={p.label} className="mt-0.5 h-4 w-4 rounded border-ink-300 text-brand-600" checked={on} disabled={last} onChange={(e) => { setRules({ ...rules, paymentMethods: e.target.checked ? [...rules.paymentMethods, p.key] : rules.paymentMethods.filter((k) => k !== p.key) }); setDirty(true); }} />
                  <span>{p.label}{p.hint && <span className="block text-xs text-ink-500">{p.hint}</span>}</span>
                </label>
              );
            })}
          </div>
        </Card>

        <Card title={<span className="flex items-center gap-2"><Icon name="phone" className="h-4 w-4 text-emerald-500" />M-Pesa at the till</span>}>
          <div className="space-y-2">
            <Checkbox label="Watch for a payment to the Paybill/Till as soon as M-Pesa is chosen" checked={rules.mpesa.watchTillPayments} onChange={(v) => set('mpesa', { watchTillPayments: v })} />
            <p className="pl-6 text-xs text-ink-500">The till starts looking by itself, with nothing to press: the customer just pays. The cashier can still send a prompt or type the M-Pesa code.</p>
            <Checkbox label="Complete the sale by itself when the payment covers it" checked={rules.mpesa.autoComplete} onChange={(v) => set('mpesa', { autoComplete: v })} />
            <p className="pl-6 text-xs text-ink-500">The receipt prints at once (with the KRA QR code when eTIMS is on). Without this the cashier presses Complete sale.</p>
          </div>
        </Card>

        <Card title={<span className="flex items-center gap-2"><Icon name="tag" className="h-4 w-4 text-amber-500" />Retail or wholesale</span>}>
          <div className="divide-y divide-ink-100 dark:divide-ink-800">
            <Toggle label="Enable wholesale mode at checkout" help="On: cashiers can switch a sale between retail and wholesale prices, and Stocktaking shows a wholesale price column that staff with price permission can update. Products without a wholesale price stay at retail. Customers assigned to wholesale pricing keep their prices either way." checked={rules.pricing.wholesaleAtTill} onChange={(v) => set('pricing', { wholesaleAtTill: v })} />
            {rules.pricing.wholesaleAtTill && <Toggle label="Take wholesale payment at the cashier desk" help="On: the person placing a wholesale order sends it to the cashier desk, where the cashier collects payment. Off: the person placing the order pays in POS." checked={rules.pricing.cashierDeskAtWholesale} onChange={(v) => set('pricing', { cashierDeskAtWholesale: v })} />}
            <Toggle label="Send every sale to the cashier desk" help="On: Checkout replaces Finalize & Pay with Send to cashier desk for retail, wholesale and contractor sales. A cashier collects payment at the cashier desk. Off: till payment stays available, except for wholesale when its separate cashier-desk setting is on." checked={rules.pricing.cashierDeskAtTill} onChange={(v) => set('pricing', { cashierDeskAtTill: v })} />
            <Field label="Orders sent to cashier desk" hint="Choose once here; checkout will use this for every cashier desk order. Printed tickets use the printer selected for this till.">
              <select className="w-full rounded-md border border-ink-300 bg-white px-3 py-2 text-sm text-ink-900 dark:border-ink-700 dark:bg-ink-900 dark:text-ink-100" value={rules.pricing.cashierOrderMode} onChange={(e) => set('pricing', { cashierOrderMode: e.target.value as 'record' | 'print' })}>
                <option value="record">Cashier desk record only</option>
                <option value="print">Print work ticket</option>
              </select>
            </Field>
            <Toggle label="Wholesale price from a quantity" help="Products with a 'wholesale from quantity' get their wholesale price by themselves when one line reaches it (e.g. 12 or more). Off: retail price whatever the quantity." checked={rules.pricing.wholesaleByQuantity} onChange={(v) => set('pricing', { wholesaleByQuantity: v })} />
            {rules.pricing.wholesaleAtTill && <Toggle label="Wholesale needs a supervisor" help="A supervisor approves wholesale sales on the till (staff card + PIN, fingerprint or email + PIN)." checked={rules.pricing.wholesaleNeedsApproval} onChange={(v) => set('pricing', { wholesaleNeedsApproval: v })} />}
            <Toggle label="Round the total to the nearest whole shilling" help="The payable is rounded to the nearest 1 shilling (e.g. 99.90 becomes 100.00, 100.30 becomes 100.00). The difference is recorded as rounding. Useful where cents are not used and for M-Pesa, which takes whole shillings." checked={rules.pricing.roundToWholeShilling ?? false} onChange={(v) => set('pricing', { roundToWholeShilling: v })} />
          </div>
        </Card>

        <Card title={<span className="flex items-center gap-2"><Icon name="users" className="h-4 w-4 text-amber-500" />Customer &amp; loyalty at checkout</span>}>
          <p className="mb-2 text-xs text-ink-500">Whether the till collects the buyer's phone number, so loyalty points have an owner. Turned off, the till never asks and sales belong to nobody.</p>
          <div className="grid gap-2 sm:grid-cols-2" data-testid="customer-rules">
            {([
              ['off', 'Do not collect it', 'No customer is shown or assigned to the sale'],
              ['ask', 'Ask at checkout', 'The cashier types the number when the customer wants points'],
              ['mpesa', 'From the M-Pesa payment', 'The number that paid is used by itself, nothing to type'],
              ['both', 'Both', 'Typed if the cashier enters one, otherwise from the M-Pesa payment'],
            ] as const).map(([v, t, d]) => (
              <button key={v} type="button" role="radio" aria-checked={rules.customer.phone === v} onClick={() => { set('customer', { phone: v }); }}
                className={cx('rounded-lg border p-3 text-left transition', rules.customer.phone === v ? 'border-brand-500 bg-brand-50 ring-1 ring-brand-500 dark:bg-brand-500/10' : 'border-ink-200 hover:border-ink-300 dark:border-ink-700')}>
                <span className="block text-sm font-semibold">{t}</span><span className="block text-xs text-ink-500">{d}</span>
              </button>
            ))}
          </div>
          {rules.customer.phone !== 'off' && (
            <div className="mt-3 space-y-2">
              <Checkbox label="Add a customer for a number that is not known yet" checked={rules.customer.createFromPhone} onChange={(v) => set('customer', { createFromPhone: v })} />
              <Checkbox label="Give loyalty points for the sale" checked={rules.customer.awardLoyalty} onChange={(v) => set('customer', { awardLoyalty: v })} />
              {rules.customer.phone !== 'mpesa' && <Checkbox label="The cashier must enter a number before completing a sale" checked={rules.customer.required} onChange={(v) => set('customer', { required: v })} />}
            </div>
          )}
        </Card>

        <Card title={<span className="flex items-center gap-2"><Icon name="lock" className="h-4 w-4 text-sky-500" />Pages cashiers can open</span>}>
          <p className="mb-2 text-xs text-ink-500">For users whose only role is <b>Cashier</b>. Checkout always stays. Sales history is off by default; turn it on here and assign <b>See own sales</b> under Roles &amp; permissions if a cashier needs it.</p>
          <div className="grid gap-1.5 sm:grid-cols-2">
            {CASHIER_PAGE_OPTIONS.map((p) => (
              <label key={p.key} className={cx('flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-sm transition', pageOn(p.key) ? 'border-brand-300 bg-brand-50/60 dark:border-brand-500/40 dark:bg-brand-500/10' : 'border-ink-200 dark:border-ink-700')}>
                <input type="checkbox" className="h-4 w-4 rounded border-ink-300 text-brand-600" checked={pageOn(p.key)} onChange={(e) => { setRules({ ...rules, cashierPages: e.target.checked ? [...rules.cashierPages, p.key] : rules.cashierPages.filter((k) => k !== p.key) }); setDirty(true); }} />
                {p.label}
              </label>
            ))}
          </div>
          <label className="mt-2 flex items-center gap-2 rounded-md border border-dashed border-ink-200 px-3 py-2 text-sm text-ink-500 dark:border-ink-700"><input type="checkbox" checked disabled className="h-4 w-4" />Checkout (always)</label>
        </Card>

        <Card className="lg:col-span-2" title={<span className="flex items-center gap-2"><Icon name="card" className="h-4 w-4 text-emerald-600" />Card machines (bank POS / PDQ)</span>}
          actions={<Button size="sm" variant="secondary" disabled={terminals.length >= 30} onClick={() => { setTerminals([...terminals, { name: '', bank: 'Equity Bank', terminalId: '' }]); setDirty(true); }}><Icon name="plus" className="h-3.5 w-3.5" />Add card machine</Button>}>
          <p className="mb-3 text-xs text-ink-500">Bank card machines work on their own: the cashier keys the amount into the machine, the customer taps or inserts the card, and the cashier enters the approval code shown on the slip. Listing your machines here lets the till record which one took each payment, for reconciliation with the bank. Online card payments go through <Link className="text-brand-600 hover:underline" to="/settings/integrations">Integrations</Link> (Pesapal and others).</p>
          {terminals.length === 0 ? <p className="text-sm text-ink-500">No card machines listed: the till still takes card payments with an approval code.</p> : (
            <div className="space-y-2">
              {terminals.map((t, i) => (
                <div key={i} role="group" aria-label={`Card machine ${i + 1}`} className="grid items-end gap-2 sm:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1fr)_auto]">
                  <Field label="Name"><Input value={t.name} maxLength={40} placeholder="e.g. Till 1 Equity PDQ" onChange={(e) => { setTerminals(terminals.map((x, j) => (j === i ? { ...x, name: e.target.value } : x))); setDirty(true); }} /></Field>
                  <Field label="Bank"><select className="input" value={t.bank} onChange={(e) => { setTerminals(terminals.map((x, j) => (j === i ? { ...x, bank: e.target.value } : x))); setDirty(true); }}>{BANKS.map((b) => <option key={b}>{b}</option>)}</select></Field>
                  <Field label="Terminal ID"><Input value={t.terminalId} maxLength={40} placeholder="TID on the machine" onChange={(e) => { setTerminals(terminals.map((x, j) => (j === i ? { ...x, terminalId: e.target.value } : x))); setDirty(true); }} /></Field>
                  <Button variant="ghost" aria-label={`Remove card machine ${i + 1}`} onClick={() => { setTerminals(terminals.filter((_, j) => j !== i)); setDirty(true); }}><Icon name="trash" className="h-4 w-4" /></Button>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
