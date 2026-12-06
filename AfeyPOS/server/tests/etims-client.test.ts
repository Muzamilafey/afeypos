import { afterEach, describe, expect, it, vi } from 'vitest';
import { EtimsClient, MockEtimsGateway, type EtimsSale } from '../src/integrations/etims/client.js';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

afterEach(() => vi.restoreAllMocks());

describe('VSCU protocol compatibility', () => {
  it('uses KRA’s documented VSCU route first', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      calls.push({ url: String(input), init });
      return json({ resultCd: '000', data: { info: { tin: 'P051234567X', bhfId: '00', sdcId: 'CU123', mrcNo: 'MRC123', lastInvcNo: 0, lastSaleInvcNo: 0, lastSaleRcptNo: 0 } } });
    });
    const client = new EtimsClient({ mode: 'vscu', environment: 'production', tin: 'P051234567X', bhfId: '00', dvcSrlNo: 'DVC123', baseUrl: 'http://127.0.0.1:8088' });

    const info = await client.initialize();

    expect(info).toMatchObject({ sdcId: 'CU123', mrcNo: 'MRC123', vscuApiVersion: 'v2' });
    expect(calls[0]!.url).toBe('http://127.0.0.1:8088/initializer/selectInitInfo');
    expect((calls[0]!.init?.headers as Record<string, string>).tin).toBeUndefined();
    expect(JSON.parse(String(calls[0]!.init?.body))).toMatchObject({ tin: 'P051234567X', bhfId: '00', dvcSrlNo: 'DVC123' });
  });

  it('refuses VSCU initialization without a complete counter baseline', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json({ resultCd: '000', data: { info: { tin: 'P051234567X', bhfId: '00', sdcId: 'CU123', mrcNo: 'MRC123' } } }));
    const client = new EtimsClient({ mode: 'vscu', environment: 'production', tin: 'P051234567X', bhfId: '00', dvcSrlNo: 'DVC123', baseUrl: 'http://127.0.0.1:8088' });

    await expect(client.initialize()).rejects.toThrow(/did not return its invoice and receipt counters/);
  });

  it('requires the receipt identifiers returned by VSCU initialization', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json({ resultCd: '000', data: { info: { tin: 'P051234567X', bhfId: '00', lastInvcNo: 0, lastSaleInvcNo: 0, lastSaleRcptNo: 0 } } }));
    const client = new EtimsClient({ mode: 'vscu', environment: 'production', tin: 'P051234567X', bhfId: '00', dvcSrlNo: 'DVC123', baseUrl: 'http://127.0.0.1:8088' });

    await expect(client.initialize()).rejects.toThrow(/SCU ID and MRC number/);
  });

  it('uses the installation-guide initializer when the VSCU spec route is not present and maps signatures', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith('/initializer/selectInitInfo')) return new Response('', { status: 404 });
      if (url.endsWith('/selectInitInfo')) return json({ resultCd: '000', data: { info: { tin: 'P051234567X', bhfId: '00', sdcId: 'CU456', mrcNo: 'MRC456', cmcKey: null, lastInvcNo: 42, lastSaleInvcNo: 41, lastSaleRcptNo: 8 } } });
      return json({ resultCd: '000', data: { rcptNo: 12, totRcptNo: 34, intrlData: 'INTERNAL', rcptSign: 'SIGNATURE', VSCURcptPbctDate: '20261127123045', sdcId: 'CU456', mrcNo: 'MRC456' } });
    });
    const client = new EtimsClient({ mode: 'vscu', environment: 'production', tin: 'P051234567X', bhfId: '00', dvcSrlNo: 'DVC456', baseUrl: 'http://127.0.0.1:8088' });

    const info = await client.initialize();
    const signature = await client.saveSale({ invcNo: 1, orgTrdInvcNo: 'SHOP-1', orgCuInvoiceNo: 'CU-OLD', itemList: [{ plu: '12345' }] } as unknown as EtimsSale);

    expect(info).toMatchObject({ vscuApiVersion: 'v2', lastInvcNo: 42, lastSaleInvcNo: 41, lastSaleRcptNo: 8 });
    expect(calls.map((x) => x.url)).toEqual([
      'http://127.0.0.1:8088/initializer/selectInitInfo',
      'http://127.0.0.1:8088/selectInitInfo',
      'http://127.0.0.1:8088/trnsSales/saveSales',
    ]);
    expect(signature).toMatchObject({ curRcptNo: 12, totRcptNo: 34, intrlData: 'INTERNAL', rcptSign: 'SIGNATURE', sdcDateTime: '20261127123045' });
    expect((calls[2]!.init?.headers as Record<string, string>).tin).toBeUndefined();
    const sent = JSON.parse(String(calls[2]!.init?.body));
    expect(sent).toMatchObject({ tin: 'P051234567X', bhfId: '00' });
    expect(sent).not.toHaveProperty('orgTrdInvcNo');
    expect(sent).not.toHaveProperty('orgCuInvoiceNo');
    expect(sent.itemList[0]).not.toHaveProperty('plu');
  });

  it('falls back to the flat legacy route only when both documented VSCU initializer paths are absent', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith('/initializer/selectInitInfo') || url.endsWith('/selectInitInfo')) return new Response('', { status: 404 });
      return json({ resultCd: '000', data: { info: { tin: 'P051234567X', bhfId: '00', sdcId: 'CU789', mrcNo: 'MRC789', lastInvcNo: 0, lastSaleInvcNo: 0, lastSaleRcptNo: 0 } } });
    });
    const client = new EtimsClient({ mode: 'vscu', environment: 'production', tin: 'P051234567X', bhfId: '00', dvcSrlNo: 'DVC789', baseUrl: 'http://127.0.0.1:8088' });

    const info = await client.initialize();

    expect(info).toMatchObject({ sdcId: 'CU789', vscuApiVersion: 'legacy' });
    expect(calls.map((x) => x.url)).toEqual([
      'http://127.0.0.1:8088/initializer/selectInitInfo',
      'http://127.0.0.1:8088/selectInitInfo',
      'http://127.0.0.1:8088/selectInitOsdcInfo',
    ]);
    expect((calls[2]!.init?.headers as Record<string, string>).tin).toBe('P051234567X');
  });

  it('explains an eTIMS 7 initialization rejection', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json({ resultCd: '7', resultMsg: 'rejected' }));
    const client = new EtimsClient({ mode: 'vscu', environment: 'production', tin: 'P051234567X', bhfId: '00', dvcSrlNo: 'DVC123', baseUrl: 'http://127.0.0.1:8088' });

    await expect(client.initialize()).rejects.toThrow(/approved this taxpayer for VSCU.*KRA-issued device serial number/);
  });

  it('uses the documented v2 item-class route and timestamp cursor by default', async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      calls.push(url);
      if (url === 'http://127.0.0.1:8088/selectItemsClass') return new Response('', { status: 404 });
      return json({ resultCd: '000', resultDt: '20261205104000', data: { itemClsList: [{ itemClsCd: '5059690800', itemClsNm: 'Retail goods', itemClsLvl: 4, useYn: 'Y' }] } });
    });
    const client = new EtimsClient({ mode: 'vscu', environment: 'production', tin: 'P051234567X', bhfId: '00', baseUrl: 'http://127.0.0.1:8088' });

    const result = await client.selectItemClasses('20000101000000');

    expect(calls).toEqual([
      'http://127.0.0.1:8088/itemClass/selectItemsClass',
    ]);
    expect(result).toMatchObject({ resultDt: '20261205104000', itemClsList: [{ itemClsCd: '5059690800' }] });
  });

  it('refuses public VSCU endpoints', () => {
    const client = new EtimsClient({ mode: 'vscu', environment: 'production', tin: 'P051234567X', bhfId: '00', baseUrl: 'https://example.com:8088' });
    expect(() => client.baseUrl).toThrow(/shop network/);
  });

  it('does not treat KRA URL or validation errors as successful duplicate invoices', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json({ resultCd: '891', resultMsg: 'An error occurred while Request URL is created.' }));
    const client = new EtimsClient({ mode: 'oscu', environment: 'sandbox', tin: 'P051234567X', bhfId: '00', cmcKey: 'CMC' });

    await expect(client.saveSale({ invcNo: 1, itemList: [] } as unknown as EtimsSale)).rejects.toThrow(/eTIMS 891/);
  });
});

describe('KRA eTIMS simulator', () => {
  it('keeps counters, signatures, and last receipts separate per simulated device', async () => {
    const left = new MockEtimsGateway('sim-device-left');
    const right = new MockEtimsGateway('sim-device-right');
    await left.initialize();
    await right.initialize();
    const makeSale = (invcNo: number, rptNo: number) => ({
      invcNo, trdInvcNo: `SIM-${invcNo}`, cfmDt: '20261206110000', rcptTyCd: 'S',
      receipt: { rptNo },
    } as unknown as EtimsSale);

    const leftFirst = await left.saveSale(makeSale(1, 1));
    const rightFirst = await right.saveSale(makeSale(1, 1));
    const leftSecond = await left.saveSale(makeSale(2, 2));

    expect(leftFirst.curRcptNo).toBe(1);
    expect(rightFirst.curRcptNo).toBe(1);
    expect(leftSecond.curRcptNo).toBe(2);
    expect(left.getLastReceipt()?.curRcptNo).toBe(2);
    expect(right.getLastReceipt()?.curRcptNo).toBe(1);
    expect(await right.findSale(makeSale(2, 2))).toBeNull();
  });
});
