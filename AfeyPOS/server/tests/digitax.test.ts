import { afterEach, describe, expect, it, vi } from 'vitest';
import { DigitaxClient, digitaxCompletedSignature, digitaxDate, digitaxOfflineUrl, digitaxStatus } from '../src/integrations/digitax/client.js';
import { digitaxTaxType } from '../src/modules/etims/digitaxFiscal.js';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

afterEach(() => vi.restoreAllMocks());

describe('DigiTax API client', () => {
  it('authenticates with X-API-Key and uses the documented reverse-credit-note endpoint', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      calls.push({ url: String(input), init });
      return json({ data: { id: 'CN-1', status: 'PENDING', trader_invoice_number: 'AF-C-abc' } });
    });
    const client = new DigitaxClient('test-key');

    await client.createCreditNote({ trader_invoice_number: 'AF-C-abc' });

    expect(calls[0]!.url).toBe('https://api.digitax.tech/ke/v2/reverse-credit-notes');
    expect((calls[0]!.init?.headers as Record<string, string>)['X-API-Key']).toBe('test-key');
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ trader_invoice_number: 'AF-C-abc' });
  });

  it('finds a sale by exact trader reference across cursor pages', async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      calls.push(url.toString());
      if (url.searchParams.get('after')) return json({ data: { data: [{ id: 'S-2', trader_invoice_number: 'AF-S-target', status: 'COMPLETED' }] } });
      return json({ data: { data: Array.from({ length: 20 }, (_, i) => ({ id: `S-${i}`, trader_invoice_number: `OTHER-${i}` })), pagination: { next: 'cursor-2' } } });
    });
    const found = await new DigitaxClient('key').findSaleByTrader('AF-S-target', new Date('2026-12-07T21:30:00.000Z'));

    expect(found).toMatchObject({ id: 'S-2', status: 'COMPLETED' });
    expect(calls).toHaveLength(2);
    expect(new URL(calls[0]!).searchParams.get('start_date')).toBe('2026-12-06');
    expect(new URL(calls[0]!).searchParams.get('end_date')).toBe('2026-12-10');
    expect(new URL(calls[1]!).searchParams.get('after')).toBe('cursor-2');
  });

  it('marks server errors during sale creation as uncertain, so callers do not blindly resend', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json({ error: 'temporarily unavailable' }, 503));
    await expect(new DigitaxClient('key').createSale({ trader_invoice_number: 'AF-S-x' })).rejects.toMatchObject({ fiscal: 'uncertain' });
  });
});

describe('DigiTax fiscal values', () => {
  it('recognizes only known queue states and requires the completed KRA fields', () => {
    expect(digitaxStatus({ status: 'queued' })).toBe('PENDING');
    expect(digitaxStatus({ status: 'submitted' })).toBe('SUBMITTED');
    expect(digitaxStatus({ status: 'mystery' })).toBe('UNKNOWN');
    expect(digitaxCompletedSignature({ status: 'COMPLETED', invoice_number: 123 })).toBeNull();
    expect(digitaxCompletedSignature({ status: 'COMPLETED', invoice_number: 123, receipt_signature: 'SIG', internal_data: 'DATA', etims_url: 'https://kra.example/receipt' })).toMatchObject({ invoiceNumber: '123', signature: 'SIG', internalData: 'DATA' });
  });

  it('formats Nairobi sale dates and validates the DigiTax lookup URL reference', () => {
    expect(digitaxDate(new Date('2026-12-07T21:30:00.000Z'))).toBe('2026-12-08');
    expect(digitaxOfflineUrl('business-1', 'AF-S-abc_123')).toBe('https://receipt.dg.tax/r/business-1/AF-S-abc_123');
    expect(digitaxOfflineUrl('business-1', 'bad reference')).toBeUndefined();
    expect(digitaxOfflineUrl('business-1', 'x'.repeat(51))).toBeUndefined();
  });
});


describe('DigiTax tax categories', () => {
  it('maps supported VAT rates and requires an explicit zero-rate category', () => {
    expect(digitaxTaxType(1600)).toBe('B');
    expect(digitaxTaxType(800)).toBe('E');
    expect(digitaxTaxType(0, 'A')).toBe('A');
    expect(digitaxTaxType(0, 'C')).toBe('C');
    expect(digitaxTaxType(0, 'D')).toBe('D');
    expect(() => digitaxTaxType(0)).toThrow(/explicit DigiTax\/KRA tax category/);
    expect(() => digitaxTaxType(1600, 'E')).toThrow(/does not match/);
  });
});
