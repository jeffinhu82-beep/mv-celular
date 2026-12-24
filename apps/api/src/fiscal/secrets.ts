import { decryptSecret, encryptSecret } from '../lib/crypto.ts';

export type FiscalSecretField = 'apiKey' | 'webhookSecret';

export function fiscalContext(slug: string, companyId: string, field: FiscalSecretField): string {
  return `fiscal:${slug}:${companyId}:${field}`;
}

export function sealFiscalSecret(value: string, key: string, slug: string, companyId: string, field: FiscalSecretField): string {
  return encryptSecret(value, key, fiscalContext(slug, companyId, field));
}

export function openFiscalSecret(sealed: string, key: string, slug: string, companyId: string, field: FiscalSecretField): string | null {
  try {
    return decryptSecret(sealed, key, fiscalContext(slug, companyId, field));
  } catch {
    return null;
  }
}

export const SINGLE_STORE_SLUG = 'loja';
