import { httpJson, IntegrationError } from '../http.js';

export interface WhatsAppTemplateProvider {
  readonly name: string;
  verify(): Promise<{ displayPhoneNumber?: string; verifiedName?: string }>;
  sendTemplate(to: string, name: string, language: string, parameters: string[]): Promise<{ providerMessageId?: string }>;
}

export interface MetaCloudConfig {
  phoneNumberId: string;
  accessToken: string;
  graphApiVersion?: string;
}

/** Official Meta WhatsApp Cloud API: approved templates only. */
export class MetaWhatsAppCloudProvider implements WhatsAppTemplateProvider {
  readonly name = 'meta_cloud';
  private readonly version: string;
  constructor(private readonly config: MetaCloudConfig) {
    this.version = config.graphApiVersion || 'v27.0';
    if (!/^v\d+\.\d+$/.test(this.version)) throw new IntegrationError('WhatsApp Graph API version must look like v27.0.', undefined, undefined, false);
    if (!/^\d{5,30}$/.test(config.phoneNumberId)) throw new IntegrationError('Enter the numeric Meta WhatsApp phone number ID.', undefined, undefined, false);
    if (!config.accessToken?.trim()) throw new IntegrationError('Enter the Meta WhatsApp Cloud API access token.', undefined, undefined, false);
  }

  private url(edge = '') {
    return `https://graph.facebook.com/${this.version}/${this.config.phoneNumberId}${edge}`;
  }

  private headers() {
    return { Authorization: `Bearer ${this.config.accessToken}`, 'Content-Type': 'application/json', Accept: 'application/json' };
  }

  async verify() {
    const response = await httpJson<any>(`${this.url()}?fields=display_phone_number,verified_name`, { method: 'GET', headers: this.headers() });
    return { displayPhoneNumber: response?.display_phone_number, verifiedName: response?.verified_name };
  }

  async sendTemplate(to: string, name: string, language: string, parameters: string[]) {
    if (!/^\d{8,15}$/.test(to)) throw new IntegrationError('WhatsApp recipient must be an international phone number without a plus sign.', undefined, undefined, false);
    if (!/^[a-z0-9_]{2,128}$/i.test(name)) throw new IntegrationError('Enter the approved WhatsApp template name from Meta.', undefined, undefined, false);
    if (!/^[a-z]{2,3}_[A-Z]{2}$/.test(language)) throw new IntegrationError('Enter the Meta template language code, for example en_US.', undefined, undefined, false);
    if (parameters.length > 20) throw new IntegrationError('WhatsApp templates can use at most 20 body parameters here.', undefined, undefined, false);
    const template = {
      name,
      language: { code: language },
      ...(parameters.length ? { components: [{ type: 'body', parameters: parameters.map((text) => ({ type: 'text', text })) }] } : {}),
    };
    const response = await httpJson<any>(this.url('/messages'), {
      method: 'POST', headers: this.headers(),
      body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'template', template }),
    });
    return { providerMessageId: response?.messages?.[0]?.id };
  }
}
