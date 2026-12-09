/**
 * Fail-closed TIMS adapter boundary. A generic ETR JSON endpoint is not a KRA protocol, and no vendor SDK/API
 * specification is bundled for the configured control units. Implement this adapter only against approved
 * manufacturer documentation; until then these methods must not send fiscal requests or invent signatures.
 */
import { IntegrationError } from '../http.js';
import type { TimsAdapter, TimsInvoice, TimsSignature, TimsStatus } from './adapter.js';
import type { IntegrationConfig } from '../../models/index.js';

type Config = InstanceType<typeof IntegrationConfig>;

const unavailable = () => new IntegrationError(
  'No KRA-approved TIMS manufacturer adapter is installed for this control unit. No fiscal request was sent.',
  501,
  undefined,
  false,
);

export class EtrProgramTimsAdapter implements TimsAdapter {
  readonly kind = 'tims_awaiting_vendor_adapter';

  constructor(_cfg: Config) {}

  getCapabilities() {
    return {
      submitInvoice: false,
      submitCreditNote: false,
      transactionStatus: false,
      safeResend: false,
      localOnly: true,
      documentation: 'awaiting_vendor_documentation' as const,
    };
  }

  async testConnection(): Promise<string> { throw unavailable(); }
  async submitInvoice(_invoice: TimsInvoice): Promise<TimsSignature> { throw unavailable(); }
  async submitCreditNote(_invoice: TimsInvoice): Promise<TimsSignature> { throw unavailable(); }
  async getTransactionStatus(_invoice: TimsInvoice): Promise<TimsStatus> { throw unavailable(); }
}
