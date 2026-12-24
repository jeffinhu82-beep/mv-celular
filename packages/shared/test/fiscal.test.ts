import { describe, expect, it } from 'vitest';
import { apportionCents, fiscalSettingsSchema, isValidGtin, productSchema, saleCreateSchema, voidDeadline, voidDeadlineDay } from '../src/index.ts';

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

describe('rateio de centavos', () => {
  it('soma exatamente o total e dá a sobra aos maiores restos, empate para o primeiro', () => {
    expect(apportionCents(1000, [3333, 13334])).toEqual([200, 800]);
    expect(apportionCents(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(apportionCents(1, [5000, 5000])).toEqual([1, 0]);
    expect(apportionCents(0, [10, 20])).toEqual([0, 0]);
    expect(apportionCents(7, [0, 10])).toEqual([0, 7]);
  });

  it('fecha o total com valores grandes e muitos itens', () => {
    const weights = Array.from({ length: 97 }, (_, index) => 19_999_99 - index * 7_919);
    for (const total of [1, 99, 12_345, 1_999_999, 19_999_999]) {
      const shares = apportionCents(total, weights);
      expect(shares.reduce((sum, share) => sum + share, 0)).toBe(total);
      expect(shares.every((share) => Number.isInteger(share) && share >= 0)).toBe(true);
    }
  });

  it('recusa total negativo, fracionário e base zerada', () => {
    expect(() => apportionCents(-1, [1])).toThrow();
    expect(() => apportionCents(1.5, [1])).toThrow();
    expect(() => apportionCents(10, [0, 0])).toThrow();
  });
});

describe('dados fiscais da loja e da venda', () => {
  const settings = {
    environment: 'homologacao',
    cnpj: '11.222.333/0001-81',
    razaoSocial: 'Loja Ficticia Ltda',
    inscricaoEstadual: '123.456.789',
    regime: 'simples_nacional',
    logradouro: 'Rua A',
    numero: 'S/N',
    bairro: 'Centro',
    codigoMunicipio: '4205407',
    municipio: 'Florianopolis',
    uf: 'SC',
    cep: '88010-000',
    nfceSeries: 1,
    pisCofinsCst: '49',
  };

  it('normaliza CNPJ, IE e CEP para dígitos', () => {
    const parsed = fiscalSettingsSchema.parse(settings);
    expect(parsed).toMatchObject({ cnpj: '11222333000181', inscricaoEstadual: '123456789', cep: '88010000', nfeSeries: null, nomeFantasia: null });
  });

  it('recusa CNPJ inválido, regime fora do Simples, série de contingência e texto com marcação', () => {
    expect(fiscalSettingsSchema.safeParse({ ...settings, cnpj: '11222333000100' }).success).toBe(false);
    expect(fiscalSettingsSchema.safeParse({ ...settings, regime: 'normal' }).success).toBe(false);
    expect(fiscalSettingsSchema.safeParse({ ...settings, nfceSeries: 890 }).success).toBe(false);
    expect(fiscalSettingsSchema.safeParse({ ...settings, razaoSocial: 'Loja <b>' }).success).toBe(false);
  });

  it('CPF do consumidor é opcional, normalizado e validado', () => {
    const base = { items: [{ productId: null, name: 'Item', qty: 1, unitPriceCents: 100 }], payments: [{ method: 'cash', amountCents: 100 }] };
    expect(saleCreateSchema.parse({ ...base, consumerCpf: '111.444.777-35' }).consumerCpf).toBe('11144477735');
    expect(saleCreateSchema.parse({ ...base, consumerCpf: '' }).consumerCpf).toBeNull();
    expect(saleCreateSchema.safeParse({ ...base, consumerCpf: '111.444.777-36' }).success).toBe(false);
    expect(saleCreateSchema.safeParse({ ...base, requestId: 'nao-e-uuid' }).success).toBe(false);
  });
});

describe('prazo da inutilização (dia 10 do mês seguinte ao da chave)', () => {
  const key = (aamm: string) => `42${aamm}11222333000181650010000000081000000081`;

  it('lê o ano e o mês da emissão na chave de acesso', () => {
    expect(key('2612')).toHaveLength(44);
    expect(voidDeadlineDay(key('2611'))).toBe('2026-12-10');
    expect(voidDeadlineDay(key('2612'))).toBe('2027-01-10');
    expect(voidDeadlineDay('42261211222333000181')).toBeNull();
    expect(voidDeadlineDay(key('2613'))).toBeNull();
    expect(voidDeadlineDay(key('2600'))).toBeNull();
  });

  it('no mês da emissão está em aberto; virado o mês, vence no dia 10; depois do dia 10, vencido', () => {
    expect(voidDeadline(key('2612'), new Date('2026-12-20T15:00:00Z'))).toEqual({ day: '2027-01-10', state: 'open' });
    expect(voidDeadline(key('2612'), new Date('2027-01-05T15:00:00Z'))).toEqual({ day: '2027-01-10', state: 'due' });
    expect(voidDeadline(key('2612'), new Date('2027-01-10T15:00:00Z'))).toEqual({ day: '2027-01-10', state: 'due' });
    expect(voidDeadline(key('2612'), new Date('2027-01-11T15:00:00Z'))).toEqual({ day: '2027-01-10', state: 'overdue' });
  });

  it('conta o dia no horário de Brasília, não em UTC', () => {
    expect(voidDeadline(key('2612'), new Date('2027-01-01T02:30:00Z'))?.state).toBe('open');
    expect(voidDeadline(key('2612'), new Date('2027-01-01T03:30:00Z'))?.state).toBe('due');
    expect(voidDeadline(key('2612'), new Date('2027-01-11T02:30:00Z'))?.state).toBe('due');
    expect(voidDeadline(key('2612'), new Date('2027-01-11T03:30:00Z'))?.state).toBe('overdue');
  });
});
