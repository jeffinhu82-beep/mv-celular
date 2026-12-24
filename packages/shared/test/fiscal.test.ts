import { describe, expect, it } from 'vitest';
import { isValidGtin, productSchema } from '../src/index.ts';

describe('GTIN', () => {
  it('aceita GTIN-8, 12, 13 e 14 com dígito verificador certo', () => {
    expect(isValidGtin('96385074')).toBe(true);
    expect(isValidGtin('036000291452')).toBe(true);
    expect(isValidGtin('7891234567895')).toBe(true);
    expect(isValidGtin('17891234567892')).toBe(true);
  });

  it('recusa dígito verificador errado, tamanho errado e letras', () => {
    expect(isValidGtin('7891234567890')).toBe(false);
    expect(isValidGtin('7891000100013')).toBe(false);
    expect(isValidGtin('1234567')).toBe(false);
    expect(isValidGtin('789123456789A')).toBe(false);
    expect(isValidGtin('')).toBe(false);
    expect(isValidGtin(null)).toBe(false);
  });
});

describe('campos fiscais do produto', () => {
  const base = { name: 'Capa', priceCents: 1000 };

  it('tira pontos, traços e espaços e mantém a origem 0', () => {
    const parsed = productSchema.parse({ ...base, ncm: '8517.13.00', cest: '21.053.00', gtin: ' 789 1234 567895 ', goodsOrigin: 0, csosn: '102' });
    expect(parsed).toMatchObject({ ncm: '85171300', cest: '2105300', gtin: '7891234567895', goodsOrigin: 0, csosn: '102' });
  });

  it('vazio e ausente viram null', () => {
    expect(productSchema.parse({ ...base, ncm: '', cest: '  ', gtin: null, csosn: '' })).toMatchObject({ ncm: null, cest: null, gtin: null, goodsOrigin: null, csosn: null });
    expect(productSchema.parse(base)).toMatchObject({ ncm: null, cest: null, gtin: null, goodsOrigin: null, csosn: null });
  });

  it('recusa NCM, CEST, origem e CSOSN fora do formato', () => {
    expect(productSchema.safeParse({ ...base, ncm: '851713' }).success).toBe(false);
    expect(productSchema.safeParse({ ...base, ncm: '8517130A' }).success).toBe(false);
    expect(productSchema.safeParse({ ...base, cest: '21053000' }).success).toBe(false);
    expect(productSchema.safeParse({ ...base, goodsOrigin: 9 }).success).toBe(false);
    expect(productSchema.safeParse({ ...base, goodsOrigin: -1 }).success).toBe(false);
    expect(productSchema.safeParse({ ...base, goodsOrigin: '0' }).success).toBe(false);
    expect(productSchema.safeParse({ ...base, csosn: '104' }).success).toBe(false);
  });
});
