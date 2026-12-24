import { describe, expect, it } from 'vitest';
import {
  DAV_AGING_WARNING_DAYS,
  DAV_OVERDUE_DAYS,
  DAV_SERVICE_ORDER_TITLE,
  davAgeDays,
  davAgeState,
  davItemIsGoods,
  davNumber,
  davOverdue,
  davReference,
  PAF_D1_LENGTH,
  PAF_D3_LENGTH,
  PAF_D4_LENGTH,
  PAF_D5_LENGTH,
  PAF_D6_LENGTH,
  pafD1,
  pafD2,
  pafD3,
  pafD4,
  pafD5,
  pafD6,
  PafLayoutError,
  type PafDavItemSource,
} from '../src/index.ts';

const field = (line: string, from: number, to: number) => line.slice(from - 1, to);
const ascii = (line: string) => /^[\x20-\x7E]+$/.test(line);

const ITEM: PafDavItemSource = {
  davNumber: '0000000007',
  addedOn: '2026-12-20',
  position: 2,
  code: '1042',
  description: 'Película de vidro 3D – iPhone 15',
  qty: 3,
  unit: 'UN',
  grossCents: 14970,
  discountCents: 1000,
  netCents: 13970,
  icmsCst: '00',
  icmsRateBps: 1700,
  ibsCbsCst: '000',
  ibsCbsClass: '000001',
  ibsStateRateBps: 10,
  ibsCityRateBps: 0,
  cancelled: false,
};

describe('numeração e referência do DAV (Req. V, I, b e IV)', () => {
  it('tem 10 dígitos de 0000000001 a 9999999999 e recusa o que fica fora da faixa', () => {
    expect(davNumber(1)).toBe('0000000001');
    expect(davNumber(42)).toBe('0000000042');
    expect(davNumber(9_999_999_999)).toBe('9999999999');
    expect(() => davNumber(10_000_000_000)).toThrow(PafLayoutError);
    expect(() => davNumber(0)).toThrow(PafLayoutError);
  });

  it('a referência na nota usa o número sem aspas, que o motor não aceita no infCpl', () => {
    expect(davReference('0000000007')).toBe('#DAV 0000000007');
  });
});

describe('registros D1, D2 e D3 do Arquivo III (itens 6.1 a 6.3)', () => {
  it('D1 tem 94 posições, CNPJ numérico, IE e IM só com dígitos e razão social em maiúsculas sem acento', () => {
    const line = pafD1({ cnpj: '11.222.333/0001-81', stateRegistration: '255.123.456', cityRegistration: null, name: 'Loja Ensaio Ação Ltda' });
    expect(line).toHaveLength(PAF_D1_LENGTH);
    expect(ascii(line)).toBe(true);
    expect(field(line, 1, 2)).toBe('D1');
    expect(field(line, 3, 16)).toBe('11222333000181');
    expect(field(line, 17, 30)).toBe('255123456     ');
    expect(field(line, 31, 44)).toBe(' '.repeat(14));
    expect(field(line, 45, 94).trimEnd()).toBe('LOJA ENSAIO ACAO LTDA');
  });

  it('D2 leva a desenvolvedora e aceita o CNPJ alfanumérico como está', () => {
    const line = pafD2({ cnpj: '12.ABC.345/01DE-35', stateRegistration: null, cityRegistration: '4321', name: 'Desenvolvedora Ensaio' });
    expect(line).toHaveLength(PAF_D1_LENGTH);
    expect(field(line, 1, 2)).toBe('D2');
    expect(field(line, 3, 16)).toBe('12ABC34501DE35');
    expect(field(line, 31, 44)).toBe('4321          ');
  });

  it('D3 tem 62 posições com nome em maiúsculas e versão', () => {
    const line = pafD3({ name: 'Loja PAF-NFC-e', version: '1.0.0' });
    expect(line).toHaveLength(PAF_D3_LENGTH);
    expect(field(line, 3, 52).trimEnd()).toBe('LOJA PAF-NFC-E');
    expect(field(line, 53, 62)).toBe('1.0.0     ');
  });
});

describe('registro D4 (item 6.4)', () => {
  const dav = {
    number: '0000000007',
    issuedOn: '2026-12-20',
    title: 'ORÇAMENTO',
    subtotalCents: 14970,
    discountCents: 500,
    totalCents: 13470,
    customerName: 'Cliente Ensaio',
    customerDocument: '111.444.777-35',
    status: 'open' as const,
  };

  it('tem 170 posições, pré-venda zerada, valores com duas casas e situação A, B ou E', () => {
    const line = pafD4(dav);
    expect(line).toHaveLength(PAF_D4_LENGTH);
    expect(ascii(line)).toBe(true);
    expect(field(line, 3, 15)).toBe('0000000007   ');
    expect(field(line, 16, 23)).toBe('20261220');
    expect(field(line, 24, 53).trimEnd()).toBe('ORCAMENTO');
    expect(field(line, 54, 73)).toBe('0'.repeat(20));
    expect(field(line, 74, 87)).toBe('00000000014970');
    expect(field(line, 88, 101)).toBe('00000000000500');
    expect(field(line, 102, 115)).toBe('00000000013470');
    expect(field(line, 116, 155).trimEnd()).toBe('Cliente Ensaio');
    expect(field(line, 156, 169)).toBe('00011144477735');
    expect(field(line, 170, 170)).toBe('A');
    expect(field(pafD4({ ...dav, status: 'closed' }), 170, 170)).toBe('B');
    expect(field(pafD4({ ...dav, status: 'invoiced' }), 170, 170)).toBe('E');
  });

  it('sem CPF ou CNPJ do adquirente o campo sai zerado', () => {
    expect(field(pafD4({ ...dav, customerName: null, customerDocument: null }), 156, 169)).toBe('0'.repeat(14));
  });
});

describe('registro D5 (item 6.5)', () => {
  it('tem 225 posições e o valor unitário já com o desconto do item', () => {
    const line = pafD5(ITEM);
    expect(line).toHaveLength(PAF_D5_LENGTH);
    expect(ascii(line)).toBe(true);
    expect(field(line, 3, 15)).toBe('0000000007   ');
    expect(field(line, 16, 23)).toBe('20261220');
    expect(field(line, 24, 26)).toBe('002');
    expect(field(line, 27, 40)).toBe('1042          ');
    expect(field(line, 41, 140).trimEnd()).toBe('Pelicula de vidro 3D iPhone 15');
    expect(field(line, 141, 154)).toBe('00000000000003');
    expect(field(line, 155, 157)).toBe('UN ');
    expect(field(line, 158, 171)).toBe('00000000014970');
    expect(field(line, 172, 185)).toBe('00000000001000');
    expect(field(line, 186, 199)).toBe('00000000004657');
    expect(field(line, 200, 201)).toBe('00');
    expect(field(line, 202, 205)).toBe('1700');
    expect(field(line, 206, 208)).toBe('000');
    expect(field(line, 209, 214)).toBe('000001');
    expect(field(line, 215, 218)).toBe('0010');
    expect(field(line, 219, 222)).toBe('0000');
    expect(field(line, 223, 223)).toBe('N');
    expect(field(line, 224, 225)).toBe('02');
  });

  it('item cancelado leva S e item avulso sai com código em branco e campos fiscais zerados', () => {
    const line = pafD5({ ...ITEM, code: null, cancelled: true, icmsCst: null, icmsRateBps: null, ibsCbsCst: null, ibsCbsClass: null, ibsStateRateBps: null, ibsCityRateBps: null });
    expect(field(line, 27, 40)).toBe(' '.repeat(14));
    expect(field(line, 200, 222)).toBe('0'.repeat(23));
    expect(field(line, 223, 223)).toBe('S');
  });
});

describe('registro D6 (item 6.6)', () => {
  it('tem 177 posições com data, hora e o tipo da alteração', () => {
    const line = pafD6({ davNumber: '0000000007', changedOn: '2026-12-21', changedAt: '093015', code: '1042', description: 'Película', qty: 3, unit: 'UN', unitPriceCents: 4990, kind: 'A' });
    expect(line).toHaveLength(PAF_D6_LENGTH);
    expect(ascii(line)).toBe(true);
    expect(field(line, 16, 23)).toBe('20261221');
    expect(field(line, 24, 29)).toBe('093015');
    expect(field(line, 30, 43)).toBe('1042          ');
    expect(field(line, 144, 157)).toBe('00000000000003');
    expect(field(line, 158, 160)).toBe('UN ');
    expect(field(line, 161, 174)).toBe('00000000004990');
    expect(field(line, 175, 176)).toBe('02');
    expect(field(line, 177, 177)).toBe('A');
  });

  it('recusa hora fora do formato HHMMSS', () => {
    expect(() => pafD6({ davNumber: '1', changedOn: '2026-12-21', changedAt: '9:30', code: null, description: 'x', qty: 1, unit: null, unitPriceCents: 1, kind: 'I' })).toThrow(PafLayoutError);
  });
});

describe('antiguidade do DAV (Ato DIAT 54/2026, Anexo II, Req. V, § 2º)', () => {
  const issued = new Date('2026-11-26T13:00:00Z');

  it('conta dias de calendário no fuso da loja, não horas corridas', () => {
    expect(davAgeDays(issued, new Date('2026-11-27T02:59:00Z'))).toBe(0);
    expect(davAgeDays(issued, new Date('2026-11-27T03:00:00Z'))).toBe(1);
    expect(davAgeDays(issued, new Date('2027-05-25T13:00:00Z'))).toBe(180);
    expect(davAgeDays(issued, new Date('2027-05-26T02:59:59Z'))).toBe(180);
    expect(davAgeDays(issued, new Date('2027-05-26T03:00:00Z'))).toBe(181);
  });

  it('só passa da regra com mais de 180 dias; o aviso começa em 150', () => {
    expect(davOverdue(180)).toBe(false);
    expect(davOverdue(181)).toBe(true);
    expect([149, 150, 180, 181].map(davAgeState)).toEqual(['ok', 'warning', 'warning', 'overdue']);
    expect(DAV_AGING_WARNING_DAYS).toBeLessThan(DAV_OVERDUE_DAYS);
  });

  it('peça é mercadoria; serviço e mão de obra não; item sem tipo (balcão) é mercadoria', () => {
    expect(davItemIsGoods('part')).toBe(true);
    expect(davItemIsGoods(null)).toBe(true);
    expect(davItemIsGoods('service')).toBe(false);
    expect(davItemIsGoods('labor')).toBe(false);
  });

  it('o título da OS cabe nos 30 caracteres do D4', () => {
    const line = pafD4({ number: '1', issuedOn: '2026-11-26', title: DAV_SERVICE_ORDER_TITLE, subtotalCents: 100, discountCents: 0, totalCents: 100, customerName: null, customerDocument: null, status: 'open' });
    expect(line).toHaveLength(PAF_D4_LENGTH);
    expect(field(line, 24, 53).trim()).toBe('ORDEM DE SERVICO');
  });
});
