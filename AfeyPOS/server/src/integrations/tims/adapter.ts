/**
 * Legacy KRA TIMS has no universal POS endpoint. The control-unit manufacturer supplies its own API/SDK, so this
 * interface accepts a TIMS invoice and returns only the control unit's real answer. A missing vendor protocol is
 * an explicit unsupported state; it must never fall through to the eTIMS OSCU/VSCU client.
 */
import type { EtrInvoice, EtrSignature } from '../etims/etr.js';

export type TimsInvoice = EtrInvoice;
export type TimsSignature = EtrSignature;
export type TimsStatus = { found: true; signature: TimsSignature } | { found: false };

export interface TimsCapabilities {
  submitInvoice: boolean;
  submitCreditNote: boolean;
  transactionStatus: boolean;
  safeResend: boolean;
  localOnly: boolean;
  documentation: 'verified' | 'partially_verified' | 'awaiting_vendor_documentation';
}

export interface TimsAdapter {
  readonly kind: string;
  getCapabilities(): TimsCapabilities;
  testConnection(): Promise<string>;
  submitInvoice(invoice: TimsInvoice): Promise<TimsSignature>;
  submitCreditNote(invoice: TimsInvoice): Promise<TimsSignature>;
  getTransactionStatus(invoice: TimsInvoice): Promise<TimsStatus>;
}
