/**
 * KRA TIMS adapters reached through a manufacturer program on the shop computer.
 * The Tremol G03 path is enabled only for an enabled TIMS integration explicitly marked KRA-approved and
 * configured with a G03 variant, CU serial and encrypted operator credentials. Generic ETR HTTP/folder settings
 * remain fail-closed because they do not define a KRA signing or transaction-lookup contract.
 */
import { IntegrationError } from '../http.js';
import { FiscalUnsupportedError } from '../fiscal/adapter.js';
import { openSecrets } from '../../modules/integrations/configs.js';
import { TremolZfpClient, type TremolConfig, type TremolG03Health, type TremolG03Lookup } from '../etims/tremol.js';
import type { TimsAdapter, TimsInvoice, TimsSignature, TimsStatus } from './adapter.js';
import type { IntegrationConfig } from '../../models/index.js';

type Config = InstanceType<typeof IntegrationConfig>;
type RecoveryHandler = NonNullable<TremolConfig['onRecovery']>;

const unavailable = () => new IntegrationError(
  'TIMS fiscal requests are disabled. Enable the approved Tremol G03 configuration, provide its CU serial and operator password, and set the KRA approval flag to true. No device request was sent.',
  501,
  { code: 'TIMS_G03_NOT_APPROVED', retryable: false },
  false,
);

/** Configuration-only check. It performs no filesystem, network, or device access. */
export function isApprovedTremolG03Config(cfg: Config): boolean {
  if (!cfg.enabled || cfg.kind !== 'tims' || cfg.provider !== 'etr') return false;
  const s = cfg.settings ?? {};
  if (s.connection !== 'tremol_g03' || s.kraApproved !== true) return false;
  if (!['G03_TYPE_B', 'G03_TYPE_C'].includes(String(s.deviceType ?? ''))) return false;
  if (!String(s.cuSerial ?? '').trim()) return false;
  return Boolean(String(openSecrets(cfg).operatorPass ?? '').trim());
}

export class EtrProgramTimsAdapter implements TimsAdapter {
  readonly kind = 'tremol_g03_tims';
  private recoveryHandler?: RecoveryHandler;

  constructor(private cfg: Config) {}

  setRecoveryHandler(handler: RecoveryHandler) {
    this.recoveryHandler = handler;
  }

  getCapabilities() {
    const enabled = isApprovedTremolG03Config(this.cfg);
    return {
      submitInvoice: enabled,
      submitCreditNote: enabled,
      transactionStatus: enabled,
      safeResend: false,
      localOnly: true,
      documentation: enabled ? 'verified' as const : 'awaiting_vendor_documentation' as const,
    };
  }

  private client() {
    if (!isApprovedTremolG03Config(this.cfg)) throw unavailable();
    const s = this.cfg.settings ?? {};
    const secrets = openSecrets(this.cfg);
    const config: TremolConfig = {
      url: String(s.url ?? 'http://127.0.0.1:4444'),
      operatorNum: String(s.operatorNumber ?? '1'),
      operatorPass: String(secrets.operatorPass ?? ''),
      requireOperatorPassword: true,
      linkMode: s.deviceLink === 'tcp' ? 'tcp' : 'serial',
      comPort: String(s.comPort ?? 'COM3'),
      baudRate: Number(s.baudRate ?? 115200),
      deviceIp: String(s.deviceIp ?? ''),
      devicePort: Number(s.devicePort ?? 34952),
      devicePassword: String(secrets.devicePassword ?? ''),
      cuSerial: String(s.cuSerial ?? ''),
      deviceType: s.deviceType as TremolConfig['deviceType'],
      timeoutSeconds: Number(s.timeoutSeconds ?? 15),
      paymentMapping: parsePaymentMapping(s.paymentMapping),
      ...(this.recoveryHandler ? { onRecovery: this.recoveryHandler } : {}),
    };
    return new TremolZfpClient(config);
  }

  async initialize(): Promise<TremolG03Health> {
    return this.client().initializeG03();
  }

  async testConnection(): Promise<string> {
    const health = await this.initialize();
    return `Tremol G03 ${health.model ?? ''} is reachable${health.cuSerialNumber ? ` (CU ${health.cuSerialNumber})` : ''}${health.clockWarning ? '; device clock needs attention' : ''}`;
  }

  async submitInvoice(invoice: TimsInvoice): Promise<TimsSignature> {
    if (invoice.type !== 'sale') throw new FiscalUnsupportedError('A non-sale invoice through submitInvoice', this.kind);
    return this.client().signG03Invoice(invoice);
  }

  async submitCreditNote(invoice: TimsInvoice): Promise<TimsSignature> {
    if (invoice.type !== 'credit_note') throw new FiscalUnsupportedError('A non-credit document through submitCreditNote', this.kind);
    return this.client().signG03Invoice(invoice);
  }

  async getTransactionStatus(invoice: TimsInvoice): Promise<TimsStatus> {
    const answer: TremolG03Lookup = await this.client().lookupG03Transaction(invoice.invoiceNumber);
    return answer.found ? { found: true, signature: answer.signature } : { found: false };
  }

  async runReport(type: 'X' | 'Z') {
    if (type !== 'X' && type !== 'Z') throw new IntegrationError('Tremol report type must be X or Z.', 400, undefined, false);
    return this.client().runG03Report(type);
  }
}

function parsePaymentMapping(value: unknown): Partial<Record<string, number>> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, number> = {};
  for (const [key, n] of Object.entries(value as Record<string, unknown>)) {
    const value = Number(n);
    if (Number.isInteger(value) && value >= 0 && value <= 4) out[key.toLowerCase()] = value;
  }
  return out;
}
