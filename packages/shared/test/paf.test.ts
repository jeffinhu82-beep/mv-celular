import { describe, expect, it } from 'vitest';
import { divRoundHalfUp, PAF_E2_LENGTH, PAF_P2_LENGTH, PAF_ROUNDING_INDICATOR, pafAscii, pafE2, pafNumber, pafP2, pafProductGaps, productSchema, type PafProductSource } from '../src/index.ts';

const PRODUCT: PafProductSource = {
  code: 1042,
  name: 'Película de vidro 3D – iPhone 15 “Pro”',
  cest: '2106400',
  ncm: '70071900',
  unit: 'UN',
  priceCents: 4990,
  ippt: 'T',
  icmsCst: '00',
  icmsRateBps: 840,
  ibsCbsCst: '000',
  ibsCbsClass: '000001',
  ibsStateRateBps: 10,
  ibsCityRateBps: 0,
};

const field = (line: string, from: number, to: number) => line.slice(from - 1, to);

describe('registro P2 do Arquivo I (Ato DIAT 54/2026, Anexo II, item 6.5)', () => {
  it('sai com 176 posições ASCII e cada campo no lugar do leiaute', () => {
    const line = pafP2(PRODUCT);
    expect(line).toHaveLength(PAF_P2_LENGTH);
    expect(/^P2[\x20-\x7E]{174}$/.test(line)).toBe(true);
    expect(field(line, 1, 2)).toBe('P2');
    expect(field(line, 3, 16)).toBe('1042          ');
    expect(field(line, 17, 23)).toBe('2106400');
    expect(field(line, 24, 31)).toBe('70071900');
    expect(field(line, 32, 131)).toBe('Pelicula de vidro 3D iPhone 15 Pro'.padEnd(100, ' '));
    expect(field(line, 132, 137)).toBe('UN    ');
    expect(field(line, 138, 138)).toBe('A');
    expect(field(line, 139, 139)).toBe('T');
    expect(field(line, 140, 141)).toBe('00');
    expect(field(line, 142, 145)).toBe('0840');
    expect(field(line, 146, 148)).toBe('000');
    expect(field(line, 149, 154)).toBe('000001');
    expect(field(line, 155, 158)).toBe('0010');
    expect(field(line, 159, 162)).toBe('0000');
    expect(field(line, 163, 176)).toBe('00000000004990');
  });

  it('sem CEST o campo fica em branco; 18% vira 1800', () => {
    const line = pafP2({ ...PRODUCT, cest: null, icmsRateBps: 1800 });
    expect(field(line, 17, 23)).toBe('       ');
    expect(field(line, 142, 145)).toBe('1800');
  });

  it('produto sem os campos da tabela de mercadorias é recusado com a lista do que falta, sem valor inventado', () => {
    const empty = { ...PRODUCT, ncm: null, unit: null, ippt: null, icmsCst: null, icmsRateBps: null, ibsCbsCst: null, ibsCbsClass: null, ibsStateRateBps: null, ibsCityRateBps: null };
    expect(pafProductGaps(empty)).toEqual([
      'NCM',
      'unidade',
      'produção própria ou de terceiros (IPPT)',
      'CST do ICMS',
      'alíquota do ICMS',
      'CST do IBS/CBS',
      'classificação tributária (cClassTrib)',
      'alíquota do IBS estadual',
      'alíquota do IBS municipal',
    ]);
    expect(() => pafP2(empty)).toThrow('produto 1042 sem NCM');
    expect(pafProductGaps({ ...PRODUCT, icmsRateBps: 0, ibsStateRateBps: 0 })).toEqual([]);
  });

  it('número que não cabe no campo é erro, nunca corte', () => {
    expect(() => pafNumber(123456, 4, 'alíquota')).toThrow('não cabe em 4 posições');
    expect(() => pafNumber(-1, 4, 'alíquota')).toThrow('não é um inteiro sem sinal');
    expect(() => pafP2({ ...PRODUCT, priceCents: 10 ** 14 })).toThrow('valor de referência');
  });

  it('o IAT é "A" porque o sistema arredonda (meio para cima), não trunca', () => {
    expect(PAF_ROUNDING_INDICATOR).toBe('A');
    expect(divRoundHalfUp(5, 2)).toBe(3);
    expect(divRoundHalfUp(7, 3)).toBe(2);
  });

  it('o texto vira ASCII sem acento, aspas tipográficas nem travessão', () => {
    expect(pafAscii('Ação “teste” — çÇ ñ º')).toBe('Acao teste cC n');
  });
});

describe('registro E2 do Arquivo I (item 6.6)', () => {
  it('sai com 151 posições, sinal, quantidade com 3 casas e as duas datas', () => {
    const line = pafE2({ code: 7, name: 'Cabo USB-C', unit: 'UN', quantity: 12, requestedOn: '2026-11-26', stockOn: '2026-11-26' });
    expect(line).toHaveLength(PAF_E2_LENGTH);
    expect(/^E2[\x20-\x7E]{149}$/.test(line)).toBe(true);
    expect(field(line, 3, 16)).toBe('7             ');
    expect(field(line, 17, 116)).toBe('Cabo USB-C'.padEnd(100, ' '));
    expect(field(line, 117, 122)).toBe('UN    ');
    expect(field(line, 123, 123)).toBe('+');
    expect(field(line, 124, 135)).toBe('000000012000');
    expect(field(line, 136, 143)).toBe('20261126');
    expect(field(line, 144, 151)).toBe('20261126');
  });

  it('estoque negativo leva "-" e a quantidade sem sinal', () => {
    const line = pafE2({ code: 7, name: 'Cabo', unit: 'UN', quantity: -2, requestedOn: '2026-11-26', stockOn: '2026-11-26' });
    expect(field(line, 123, 123)).toBe('-');
    expect(field(line, 124, 135)).toBe('000000002000');
  });
});

describe('campos do PAF no cadastro do produto', () => {
  const base = { name: 'Capinha', priceCents: 1000 };

  it('aceita os campos completos e deixa vazio como nulo', () => {
    const parsed = productSchema.parse({ ...base, ippt: 'T', icmsCst: '00', icmsRateBps: 840, ibsCbsCst: '000', ibsCbsClass: '000001', ibsStateRateBps: 10, ibsCityRateBps: 0 });
    expect(parsed).toMatchObject({ ippt: 'T', icmsCst: '00', icmsRateBps: 840, ibsCbsCst: '000', ibsCbsClass: '000001', ibsStateRateBps: 10, ibsCityRateBps: 0 });
    expect(productSchema.parse(base)).toMatchObject({ ippt: null, icmsCst: null, icmsRateBps: null, ibsCbsCst: null, ibsCbsClass: null, ibsStateRateBps: null, ibsCityRateBps: null });
  });

  it('recusa formato errado', () => {
    for (const wrong of [{ icmsCst: '1' }, { ibsCbsCst: '00' }, { ibsCbsClass: '12345' }, { ippt: 'X' }, { icmsRateBps: 10000 }, { ibsCityRateBps: -1 }]) {
      expect(productSchema.safeParse({ ...base, ...wrong }).success, JSON.stringify(wrong)).toBe(false);
    }
  });
});
