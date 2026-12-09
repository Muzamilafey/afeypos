import { describe, expect, it, vi } from 'vitest';
import { EtrProgramTimsAdapter } from '../src/integrations/tims/etrProgram.js';
import type { IntegrationConfig } from '../src/models/index.js';

describe('legacy TIMS adapter boundary', () => {
  const adapter = new EtrProgramTimsAdapter({} as InstanceType<typeof IntegrationConfig>);

  it('stays explicitly disabled until an approved manufacturer protocol is implemented', () => {
    expect(adapter.getCapabilities()).toEqual({
      submitInvoice: false,
      submitCreditNote: false,
      transactionStatus: false,
      safeResend: false,
      localOnly: true,
      documentation: 'awaiting_vendor_documentation',
    });
  });

  it('never sends requests or fabricates a fiscal signature', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(adapter.submitInvoice({} as any)).rejects.toMatchObject({ status: 501, retryable: false });
    await expect(adapter.submitCreditNote({} as any)).rejects.toMatchObject({ status: 501, retryable: false });
    await expect(adapter.testConnection()).rejects.toMatchObject({ status: 501, retryable: false });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
