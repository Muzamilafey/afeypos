import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { dateTimeValue, parseZfp, TremolZfpClient, TremolGateway } from '../src/integrations/etims/tremol.js';
import { EtrProgramTimsAdapter } from '../src/integrations/tims/etrProgram.js';
import type { EtimsSale } from '../src/integrations/etims/client.js';
import type { EtrInvoice } from '../src/integrations/etims/etr.js';

// Stand-in for the ZFP Lab Server Direct API using response shapes from the supplied SDK XML files.
const calls: string[] = [];
let mode: 'ok' | 'refuse' | 'no-signature' | 'g03-legacy' | 'g03-blank-signature' | 'g03-wrong-group' = 'ok';
let currentInfoCount = 0;
let clockOffsetSeconds = 0;
let g03ReceiptOpen = false;
let g03HsClassByCode: Record<string, string> = { '0108.11.00': 'A' };
let g03HsRows = [
  { code: '0025.11.00', name: 'CEREALS', taxable: '0', unit: 'KG', rate: '0.00' },
  { code: '1234.56.78', name: 'EXEMPT ITEM', taxable: '1', unit: 'PC', rate: '0.00' },
  { code: '0108.11.00', name: 'RICE', taxable: '0', unit: 'KG', rate: '16.00' },
];
let g03PostedTotals: Record<string, number> = { A: 0, B: 0, C: 0, D: 0, E: 0 };
let server: http.Server;
let base = '';

function g03DateTime(offsetSeconds = 0) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Nairobi', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(Date.now() + offsetSeconds * 1000));
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? '';
  return `${part('day')}-${part('month')}-${part('year')} ${part('hour')}:${part('minute')}`;
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? '').replace(/^\//, ''));
    calls.push(path);
    const name = path.replace(/\(.*/, '');
    res.setHeader('Content-Type', 'application/xml');
    if (name === 'ReadDateTime') return res.end(`<Res Code="0"><Res Name="DateTime" Value="${g03DateTime(clockOffsetSeconds)}"/></Res>`);
    if (name === 'ReadCUnumbers') return res.end('<Res Code="0"><Res Name="SerialNumber" Value="KRAMW011202207060077"/></Res>');
    if (name === 'ReadVATrates' && mode.startsWith('g03-')) return res.end('<Res Code="0"><Res Name="VATrateA" Value="16.00%"/><Res Name="VATrateB" Value="8.00%"/><Res Name="VATrateC" Value="0.00%"/><Res Name="VATrateD" Value="0.00%"/><Res Name="VATrateE" Value="0.00%"/></Res>');
    if (name === 'ReadHScodeNumber' && mode.startsWith('g03-')) return res.end(`<Res Code="0"><Res Name="HScodesNumber" Value="${g03HsRows.length}"/></Res>`);
    if (name === 'ReadHScode' && mode.startsWith('g03-')) {
      const index = Number(new URLSearchParams(path.slice(path.indexOf('(') + 1, -1)).get('HS_Number'));
      const item = g03HsRows[index - 1] ?? { code: '', name: '', taxable: '0', unit: '', rate: '0.00' };
      return res.end(`<Res Code="0"><Res Name="HS_Number" Value="${index}"/><Res Name="HS_Code" Value="${item.code}"/><Res Name="HS_Name" Value="${item.name}"/><Res Name="OptionTaxable" Value="${item.taxable}"/><Res Name="MesureUnit" Value="${item.unit}"/><Res Name="VAT_Rate" Value="${item.rate}"/></Res>`);
    }
    if (name === 'ReadCurrentReceiptInfo' && mode.startsWith('g03-')) {
      currentInfoCount += 1;
      if (currentInfoCount === 1) return res.end('<Res Code="0"><Res Name="OptionIsReceiptOpened" Value="0"/></Res>');
      if (mode === 'g03-wrong-group' && currentInfoCount === 2) return res.end('<Res Code="0"><Res Name="OptionIsReceiptOpened" Value="1"/><Res Name="SubtotalAmountVATGA" Value="0.00"/><Res Name="SubtotalAmountVATGB" Value="116.00"/><Res Name="SubtotalAmountVATGC" Value="0.00"/><Res Name="SubtotalAmountVATGD" Value="0.00"/><Res Name="SubtotalAmountVATGE" Value="0.00"/></Res>');
      if (mode === 'g03-wrong-group' && currentInfoCount > 2) return res.end('<Res Code="0"><Res Name="OptionIsReceiptOpened" Value="0"/></Res>');
      const totals = Object.entries(g03PostedTotals).map(([group, amount]) => `<Res Name="SubtotalAmountVATG${group}" Value="${amount.toFixed(2)}"/>`).join('');
      return res.end(`<Res Code="0"><Res Name="OptionIsReceiptOpened" Value="${g03ReceiptOpen ? '1' : '0'}"/>${totals}</Res>`);
    }
    if (name === 'OpenReceipt' || name === 'OpenInvoiceWithFreeCustomerData' || name === 'OpenCreditNoteWithFreeCustomerData') {
      g03ReceiptOpen = true;
      return res.end('<Res Code="0"/>');
    }
    if (name === 'SellPLUfromExtDB_HS' && mode.startsWith('g03-')) {
      const raw = path.slice(path.indexOf('(') + 1, -1);
      const args = Object.fromEntries(raw.split(',').map((part) => { const i = part.indexOf('='); return [part.slice(0, i), part.slice(i + 1)]; }));
      const group = g03HsClassByCode[args.HSCode ?? ''];
      if (group) {
        const gross = Number(args.Price) * Number(args.Quantity ?? '1') * (1 + Number(args.DiscAddP ?? '0') / 100);
        g03PostedTotals[group] = (g03PostedTotals[group] ?? 0) + gross;
      }
      return res.end('<Res Code="0"/>');
    }
    if (name === 'CancelReceipt') {
      g03ReceiptOpen = false;
      return res.end('<Res Code="0"/>');
    }
    if (name === 'CloseReceipt' && mode === 'g03-blank-signature') return res.end('<Res Code="0"><Res Name="InvoiceNum" Value="0000000000000000000"/><Res Name="QRcode" Value="                                                                                                                                "/></Res>');
    if (name === 'CloseReceipt' && mode === 'g03-legacy') return res.end('<Res Code="0"><Res Name="InvoiceNum" Value="2026122400000000001"/><Res Name="QRcode" Value="https://verification.kra.go.ke/receipt/1"/></Res>');
    if (mode === 'refuse' && name === 'CashPayCloseReceipt') return res.end('<Res Code="58" Technical="Receipt not open"/>');
    if (name === 'ReadVersion') return res.end('<Res Code="0"><Res Name="Model" Value="Tremol G03"/></Res>');
    if (name === 'ReadSerialAndFiscalNums') return res.end('<Res Code="0"><Res Name="SerialNumber" Value="KRAMW011202207061496"/><Res Name="FMNumber" Value="FM001"/></Res>');
    if (name === 'ReadStatus') return res.end('<Res Code="0"><Res Name="Printer_not_ready_no_paper" Value="0"/></Res>');
    if (name === 'ReadVATrates') return res.end('<Res Code="0"><Res Name="VATrateE" Value="16.00%"/></Res>');
    if (name === 'ReadPLUallData') return res.end('<Res Code="0"><Res Name="PLUNum" Value="00001"/><Res Name="PLUName" Value="Milk"/><Res Name="OptionVATClass" Value="2"/></Res>');
    if (name === 'ReadLastReceiptNum') return res.end('<Res Code="0"><Res Name="TotalFiscalRcpCounter" Value="4"/><Res Name="TotalRefundRcpCounter" Value="0"/></Res>');
    if (name === 'ReadPayments') return res.end('<Res Code="0"><Res Name="NamePaym0" Value="Cash"/><Res Name="NamePaym1" Value="Card"/><Res Name="NamePaym2" Value="Bank"/><Res Name="NamePaym3" Value="Other"/></Res>');
    if (name === 'ReadCurrentReceiptInfo') {
      currentInfoCount += 1;
      if (currentInfoCount === 1) return res.end('<Res Code="0"><Res Name="OptionIsReceiptOpened" Value="0"/></Res>');
      return res.end('<Res Code="0"><Res Name="OptionIsReceiptOpened" Value="1"/><Res Name="SubtotalAmountVATGE" Value="116.00"/></Res>');
    }
    if (name === 'CashPayCloseReceipt') {
      if (mode === 'no-signature') return res.end('<Res Code="0"/>');
      return res.end('<Res Code="0"><Res Name="cuInvoiceNumber" Value="KRAMW011202207061496000000123"/><Res Name="cuSerialNumber" Value="KRAMW011202207061496"/><Res Name="qrCode" Value="https://itax.kra.go.ke/KRA-Portal/invoiceChk.htm?invoiceNo=123"/><Res Name="dateTime" Value="20261108120000"/></Res>');
    }
    return res.end('<Res Code="0"/>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

beforeEach(() => {
  calls.length = 0;
  currentInfoCount = 0;
  clockOffsetSeconds = 0;
  g03ReceiptOpen = false;
  g03HsClassByCode = { '0108.11.00': 'A', '': 'A' };
  g03HsRows = [
    { code: '0025.11.00', name: 'CEREALS', taxable: '0', unit: 'KG', rate: '0.00' },
    { code: '1234.56.78', name: 'EXEMPT ITEM', taxable: '1', unit: 'PC', rate: '0.00' },
    { code: '0108.11.00', name: 'RICE', taxable: '0', unit: 'KG', rate: '16.00' },
  ];
  g03PostedTotals = { A: 0, B: 0, C: 0, D: 0, E: 0 };
});

const sale = (): EtimsSale => ({
  invcNo: 123, orgInvcNo: 0, trdInvcNo: '1001', custTin: null, custNm: null, salesTyCd: 'N', rcptTyCd: 'S', pmtTyCd: '01', salesSttsCd: '02',
  cfmDt: '20261108120000', salesDt: '20261108', totItemCnt: 1, taxblAmtB: 100, taxAmtB: 16, taxRtB: 16, totTaxblAmt: 100, totTaxAmt: 16, totAmt: 116,
  prchrAcptcYn: 'N', remark: null, regrId: 'pos', regrNm: 'POS', modrId: 'pos', modrNm: 'POS',
  receipt: { rptNo: 123, trdeNm: 'Shop', prchrAcptcYn: 'N' },
  itemList: [{ itemSeq: 1, itemCd: 'KE2NTU0000001', plu: '1', itemClsCd: '50202200', itemNm: 'Milk', bcd: null, pkgUnitCd: 'NT', pkg: 1, qtyUnitCd: 'U', qty: 1, prc: 116, splyAmt: 116, dcRt: 0, dcAmt: 0, taxTyCd: 'B', taxblAmt: 100, taxAmt: 16, totAmt: 116 }],
} as EtimsSale);

const g03Invoice = (): EtrInvoice => ({
  type: 'sale', invoiceNumber: 'INV/1/2026/123456', sequence: 1, dateTime: '2026-12-24T21:00:00+03:00',
  seller: { name: 'Afey Supermarket' }, buyer: {}, cashier: 'POS', payment: 'cash',
  items: [{ name: 'Rice', code: 'RICE-1', hsCode: '0108.11.00', quantity: 1, unit: 'pcs', unitPrice: 116, discount: 0, total: 116, taxCode: 'B', taxRate: 16, taxAmount: 16 }],
  totals: { taxable: 100, tax: 16, total: 116, byTax: [{ code: 'B', rate: 16, taxable: 100, tax: 16 }] },
});

describe('Tremol ZFP Lab Server Direct API', () => {
  it('parses root and nested SDK result fields, including nonzero device codes', () => {
    expect(parseZfp('<Res Code="0" A="x"/>')).toMatchObject({ code: 0, attrs: { A: 'x' } });
    expect(parseZfp('<Res Code="0"><Res Name="Model" Value="G03 &amp; fiscal"/></Res>')).toMatchObject({ code: 0, attrs: { Model: 'G03 & fiscal' } });
    expect(Number.isFinite(dateTimeValue('25-12-2026 00:46'))).toBe(true);
    expect(parseZfp('<Res Code="58" Technical="busy"/>').code).toBe(58);
  });

  it('reads the model, serial and status for connection testing', async () => {
    const c = new TremolZfpClient({ url: base });
    expect((await c.readVersion()).attrs.Model).toBe('Tremol G03');
    expect((await c.readSerialAndFiscalNums()).attrs.SerialNumber).toBe('KRAMW011202207061496');
    expect((await c.readStatus()).attrs.Printer_not_ready_no_paper).toBe('0');
  });

  it('reads the actual G03 HS catalogue and VAT rates using the Kenya SDK read-only commands', async () => {
    mode = 'g03-legacy';
    currentInfoCount = 0;
    calls.length = 0;
    const result = await new TremolZfpClient({ url: base, cuSerial: 'KRAMW011202207060077' }).readHSCodes();
    expect(result).toMatchObject({
      vatRates: { A: 16, B: 8 },
      codes: [
        { number: 1, code: '0025.11.00', name: 'CEREALS', exempt: false, unit: 'KG', vatRate: 0 },
        { number: 2, code: '1234.56.78', name: 'EXEMPT ITEM', exempt: true, unit: 'PC', vatRate: 0 },
        { number: 3, code: '0108.11.00', name: 'RICE', exempt: false, unit: 'KG', vatRate: 16 },
      ],
    });
    expect(calls.map((call) => call.replace(/\(.*/, ''))).toEqual(['ReadStatus', 'ReadCurrentReceiptInfo', 'ReadCUnumbers', 'ReadHScodeNumber', 'ReadHScode', 'ReadHScode', 'ReadHScode', 'ReadVATrates']);
    expect(calls[4]).toContain('HS_Number=1');
  });

  it.each(['G03_TYPE_B', 'G03_TYPE_C'] as const)('keeps configured %s separate from CU-reported model identity', async (configuredDeviceType) => {
    mode = 'g03-legacy';
    currentInfoCount = 0;
    calls.length = 0;
    const health = await new TremolZfpClient({ url: base, cuSerial: 'KRAMW011202207060077', deviceType: configuredDeviceType }).initializeG03();
    expect(health).toMatchObject({ model: 'Tremol G03', configuredDeviceType, cuSerialNumber: 'KRAMW011202207060077' });
  });

  it('allows read-only G03 onboarding and HS discovery before approval, while blocking signing', async () => {
    mode = 'g03-legacy';
    currentInfoCount = 0;
    calls.length = 0;
    const adapter = new EtrProgramTimsAdapter({
      _id: 'test-config', kind: 'tims', provider: 'etr', enabled: true,
      settings: { connection: 'tremol_g03', deviceType: 'G03_TYPE_B', cuSerial: 'KRAMW011202207060077', kraApproved: false, url: base },
    } as any);
    await expect(adapter.readHSCodes()).resolves.toMatchObject({ vatRates: { A: 16, B: 8 } });
    expect(calls.map((call) => call.replace(/\(.*/, ''))).toContain('ReadHScodeNumber');
    calls.length = 0;
    await expect(adapter.submitInvoice(g03Invoice())).rejects.toThrow(/set KRA approval to true only after the CU is approved/);
    expect(calls).toEqual([]);
  });

  it('validates the programmed PLU and VAT, then follows the SDK receipt sequence', async () => {
    mode = 'ok';
    currentInfoCount = 0;
    calls.length = 0;
    const gateway = new TremolGateway({ url: base, operatorNum: '1', operatorPass: '0', vatClassByTaxCode: { B: '2' } });
    const sig = await gateway.saveSale(sale());
    const names = calls.map((c) => c.replace(/\(.*/, ''));
    expect(names).toEqual(['ReadStatus', 'ReadCurrentReceiptInfo', 'ReadVATrates', 'ReadPLUallData', 'OpenReceipt', 'SellPLUFromFD_DB', 'ReadCurrentReceiptInfo', 'CashPayCloseReceipt']);
    expect(calls.find((c) => c.startsWith('OpenReceipt('))).toContain('OperNum=1,OperPass=0,OptionReceiptFormat=1,OptionFiscalRcpPrintType=0');
    expect(calls.find((c) => c.startsWith('SellPLUFromFD_DB('))).toContain('OptionSign=+,PLUNum=00001,Price=116.00,Quantity=1');
    expect(sig.cuInvoiceNo).toBe('KRAMW011202207061496000000123');
    expect(sig.qrUrl).toContain('itax.kra.go.ke');
    expect(sig.rcptSign).toBe('KRAMW011202207061496000000123');
  });

  it('does not open a receipt without a product PLU', async () => {
    calls.length = 0;
    await expect(new TremolGateway({ url: base, vatClassByTaxCode: { B: '2' } }).saveSale({ ...sale(), itemList: [{ ...sale().itemList[0]!, plu: null }] })).rejects.toThrow(/needs its 1–5 digit Tremol PLU/);
    expect(calls).toEqual([]);
  });

  it('treats a nonzero device code as a refusal and never calls it signed', async () => {
    mode = 'refuse';
    currentInfoCount = 0;
    await expect(new TremolGateway({ url: base, vatClassByTaxCode: { B: '2' } }).saveSale(sale())).rejects.toThrow(/refused CashPayCloseReceipt/);
  });

  it('leaves a closed device receipt for reconciliation when the SDK has no KRA invoice signature', async () => {
    mode = 'no-signature';
    currentInfoCount = 0;
    await expect(new TremolGateway({ url: base, vatClassByTaxCode: { B: '2' } }).saveSale(sale())).rejects.toThrow(/did not include a KRA CU invoice number\/signature/);
  });

  it('uses the installed legacy SellPLUfromExtDB_HS definition and verifies the mapped VAT subtotal before close', async () => {
    mode = 'g03-legacy';
    currentInfoCount = 0;
    calls.length = 0;
    const client = new TremolZfpClient({ url: base, cuSerial: 'KRAMW011202207060077' });
    const signature = await client.signG03Invoice(g03Invoice());
    const names = calls.map((call) => call.replace(/\(.*/, ''));
    expect(names).toEqual(['ReadStatus', 'ReadCurrentReceiptInfo', 'ReadCUnumbers', 'ReadDateTime', 'ReadVATrates', 'OpenReceipt', 'SellPLUfromExtDB_HS', 'ReadStatus', 'ReadVATrates', 'ReadCurrentReceiptInfo', 'CloseReceipt', 'ReadDateTime']);
    expect(calls.find((call) => call.startsWith('SellPLUfromExtDB_HS('))).toContain('NamePLU=Rice,Price=116.00,HSCode=0108.11.00,Quantity=1.000,DiscAddP=0.00');
    expect(signature.cuInvoiceNo).toBe('2026122400000000001');
    expect(signature.qrUrl).toBe('https://verification.kra.go.ke/receipt/1');
  });

  it('uses the supported HS command by default and never calls the class-A-only command', async () => {
    mode = 'g03-legacy';
    currentInfoCount = 0;
    calls.length = 0;
    const client = new TremolZfpClient({ url: base, cuSerial: 'KRAMW011202207060077' });
    const signature = await client.signG03Invoice(g03Invoice());
    const line = calls.find((call) => call.startsWith('SellPLUfromExtDB_HS('));
    expect(line).toContain('NamePLU=Rice,Price=116.00,HSCode=0108.11.00');
    expect(calls.some((call) => call.startsWith('SellPLUfromExtDB('))).toBe(false);
    expect(calls.some((call) => call.startsWith('SellPLUwithSpecifiedVAT('))).toBe(false);
    expect(signature.cuInvoiceNo).toBe('2026122400000000001');
  });

  it('shows every VAT group when the CU subtotal is posted under a different group and cancels before close', async () => {
    mode = 'g03-wrong-group';
    currentInfoCount = 0;
    calls.length = 0;
    const client = new TremolZfpClient({ url: base, cuSerial: 'KRAMW011202207060077' });
    await expect(client.signG03Invoice(g03Invoice())).rejects.toThrow(/Expected by group: A=116\.00, B=0\.00.*CU readback: A=0\.00, B=116\.00.*HS 0108\.11\.00.*expected G03 VAT class/);
    const names = calls.map((call) => call.replace(/\(.*/, ''));
    expect(names).toContain('CancelReceipt');
    expect(names).not.toContain('CloseReceipt');
  });

  it('rejects an unknown HS code before OpenReceipt instead of making a cancelled fiscal receipt', async () => {
    mode = 'g03-legacy';
    currentInfoCount = 0;
    calls.length = 0;
    const invoice = g03Invoice();
    invoice.items[0] = { ...invoice.items[0]!, hsCode: '9999.99.99' };
    const client = new TremolZfpClient({ url: base, cuSerial: 'KRAMW011202207060077' });
    await expect(client.signG03Invoice(invoice)).rejects.toThrow(/HS code 9999\.99\.99 is not programmed in this G03.*receipt was not opened/);
    const names = calls.map((call) => call.replace(/\(.*/, ''));
    expect(names).not.toContain('OpenReceipt');
    expect(names).not.toContain('CancelReceipt');
  });

  it('requires a programmed 16% NO HS CODE row before opening a class A receipt', async () => {
    mode = 'g03-legacy';
    currentInfoCount = 0;
    calls.length = 0;
    const invoice = g03Invoice();
    invoice.items[0] = { ...invoice.items[0]!, hsCode: '', hsName: '' };
    const client = new TremolZfpClient({ url: base, cuSerial: 'KRAMW011202207060077' });
    await expect(client.signG03Invoice(invoice)).rejects.toThrow(/no blank-code taxable HS row programmed at 16\.00%.*receipt was not opened/);
    expect(calls.map((call) => call.replace(/\(.*/, ''))).not.toContain('OpenReceipt');
  });

  it('signs a standard 16% class A item when the G03 has its NO HS CODE row', async () => {
    mode = 'g03-legacy';
    currentInfoCount = 0;
    calls.length = 0;
    g03HsRows.push({ code: '', name: 'NO HS CODE', taxable: '0', unit: 'PC', rate: '16.00' });
    const invoice = g03Invoice();
    invoice.items[0] = { ...invoice.items[0]!, hsCode: '', hsName: '' };
    const client = new TremolZfpClient({ url: base, cuSerial: 'KRAMW011202207060077' });
    await expect(client.signG03Invoice(invoice)).resolves.toMatchObject({ cuInvoiceNo: '2026122400000000001' });
    expect(calls.find((call) => call.startsWith('SellPLUfromExtDB_HS('))).toContain('HSCode=,Quantity=1.000');
  });

  it('still blocks a non-A VAT class without an HS code before opening a receipt', async () => {
    mode = 'g03-legacy';
    currentInfoCount = 0;
    calls.length = 0;
    const invoice = g03Invoice();
    invoice.items[0] = { ...invoice.items[0]!, hsCode: '', unitPrice: 108, taxCode: 'B', taxRate: 8, taxAmount: 8, total: 108 };
    invoice.totals = { taxable: 100, tax: 8, total: 108, byTax: [{ code: 'B', rate: 8, taxable: 100, tax: 8 }] };
    const client = new TremolZfpClient({ url: base, cuSerial: 'KRAMW011202207060077' });
    await expect(client.signG03Invoice(invoice)).rejects.toThrow(/no blank-code taxable HS row programmed at 8\.00%/);
    expect(calls.map((call) => call.replace(/\(.*/, ''))).not.toContain('OpenReceipt');
  });

  it('blocks a G03 sale before opening a receipt when its clock is more than five minutes off', async () => {
    mode = 'g03-legacy';
    currentInfoCount = 0;
    clockOffsetSeconds = 600;
    calls.length = 0;
    try {
      await expect(new TremolZfpClient({ url: base, cuSerial: 'KRAMW011202207060077' }).signG03Invoice(g03Invoice()))
        .rejects.toThrow(/clock is .* minutes ahead of this POS computer.*No invoice was opened/);
      expect(calls.map((call) => call.replace(/\(.*/, ''))).not.toContain('OpenReceipt');
    } finally {
      clockOffsetSeconds = 0;
    }
  });

  it('does not treat the old POS zero invoice number and blank QR response as a signed receipt', async () => {
    mode = 'g03-blank-signature';
    currentInfoCount = 0;
    calls.length = 0;
    const client = new TremolZfpClient({ url: base, cuSerial: 'KRAMW011202207060077' });
    await expect(client.signG03Invoice(g03Invoice())).rejects.toThrow(/may have signed .* but its reply did not include both/);
  });

  it('uses the product rate to validate zero-rated class C against the HS-programmed CU total', async () => {
    mode = 'g03-legacy';
    currentInfoCount = 0;
    calls.length = 0;
    const invoice = g03Invoice();
    invoice.items[0]!.taxCode = 'C';
    invoice.items[0]!.taxRate = 0;
    invoice.items[0]!.unitPrice = 100;
    invoice.items[0]!.total = 100;
    invoice.items[0]!.taxAmount = 0;
    invoice.totals = { taxable: 100, tax: 0, total: 100, byTax: [{ code: 'C', rate: 0, taxable: 100, tax: 0 }] };
    g03HsClassByCode = { '0108.11.00': 'C' };
    g03HsRows[2] = { ...g03HsRows[2]!, rate: '0.00' };
    const client = new TremolZfpClient({ url: base, cuSerial: 'KRAMW011202207060077' });
    await client.signG03Invoice(invoice);
    expect(calls.find((call) => call.startsWith('SellPLUfromExtDB_HS('))).toContain('HSCode=0108.11.00');
    expect(calls.map((call) => call.replace(/\(.*/, ''))).toContain('CloseReceipt');
  });

  it('refuses a non-local ZFP address', async () => {
    await expect(new TremolZfpClient({ url: 'http://8.8.8.8:4444/' }).readVersion()).rejects.toThrow(/this computer or the shop network/);
  });
});
