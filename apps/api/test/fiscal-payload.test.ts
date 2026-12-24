import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildNfce, fiscalText, type FiscalProductSource, type NfceSource } from '../src/fiscal/payload.ts';
import { signWebhook, verifyWebhook } from '../src/fiscal/webhook.ts';

const PRODUCT: FiscalProductSource = {
  id: 'p1',
  type: 'product',
  code: 1042,
  name: 'Capinha "Premium" <iPhone>',
  gtin: '7891234567895',
  ncm: '39269090',
  cest: null,
  cfop: '5102',
  unit: 'UN',
  goodsOrigin: 0,
  csosn: '102',
};

function source(overrides: Partial<NfceSource> = {}): NfceSource {
  return {
    saleNumber: 'V-000010',
    items: [{ productId: 'p1', name: PRODUCT.name, qty: 3, unitPriceCents: 1999, discountCents: 0, totalCents: 5997 }],
    products: new Map([['p1', PRODUCT]]),
    cartDiscountCents: 0,
    totalCents: 5997,
    remainingCents: 0,
    payments: [{ method: 'cash', coveredCents: 5997, surchargeCents: 0, changeCents: 3 }],
    consumerCpf: null,
    pisCofinsCst: '49',
    ...overrides,
  };
}

describe('NFC-e a partir da venda', () => {
  it('leva quantidade, valor unitário em centavos, GTIN e troco; texto sem marcação', () => {
    const built = buildNfce(source());
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const nota = built.nota as any;
    expect(nota.itens[0]).toMatchObject({ codigo: '1042', descricao: 'Capinha Premium iPhone', gtin: '7891234567895', quantidade: '3', valorUnitarioCentavos: 1999 });
    expect(nota.itens[0].descontoCentavos).toBeUndefined();
    expect(nota.pagamentos).toEqual([{ forma: 'dinheiro', valorCentavos: 6000 }]);
    expect(nota.trocoCentavos).toBe(3);
    expect(nota.destinatario).toBeUndefined();
    expect(nota.informacoesComplementares).toBe('Venda V-000010');
  });

  it('desconto do item e do total somam no vDesc do item e fecham com o total da venda', () => {
    const items = [
      { productId: 'p1', name: 'A', qty: 1, unitPriceCents: 1001, discountCents: 1, totalCents: 1000 },
      { productId: 'p1', name: 'B', qty: 2, unitPriceCents: 1000, discountCents: 0, totalCents: 2000 },
    ];
    const built = buildNfce(source({ items, cartDiscountCents: 100, totalCents: 2900, payments: [{ method: 'pix', coveredCents: 2900, surchargeCents: 0, changeCents: 0 }] }));
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const itens = (built.nota as any).itens;
    expect(itens.map((entry: any) => entry.descontoCentavos)).toEqual([1 + 33, 67]);
    expect((built.nota as any).trocoCentavos).toBeUndefined();
  });

  it('várias formas de pagamento e troco só do dinheiro', () => {
    const built = buildNfce(
      source({
        payments: [
          { method: 'credit', coveredCents: 3000, surchargeCents: 0, changeCents: 0 },
          { method: 'cash', coveredCents: 2997, surchargeCents: 0, changeCents: 1003 },
        ],
      }),
    );
    expect(built.ok && (built.nota as any).pagamentos).toEqual([
      { forma: 'cartao_credito', valorCentavos: 3000 },
      { forma: 'dinheiro', valorCentavos: 4000 },
    ]);
  });

  it('para antes de enviar quando a regra fiscal ainda depende de decisão', () => {
    const pending = buildNfce(source({ remainingCents: 997, payments: [{ method: 'cash', coveredCents: 5000, surchargeCents: 0, changeCents: 0 }] }));
    expect(pending.ok).toBe(false);
    const surcharge = buildNfce(source({ payments: [{ method: 'credit', coveredCents: 5997, surchargeCents: 210, changeCents: 0 }] }));
    expect(!surcharge.ok && surcharge.errors[0]).toContain('acréscimo');
  });

  it('exige CPF a partir de R$ 10.000,00 e recusa acima do teto da NFC-e', () => {
    const big = { items: [{ productId: 'p1', name: 'X', qty: 1, unitPriceCents: 1_000_000, discountCents: 0, totalCents: 1_000_000 }], totalCents: 1_000_000, payments: [{ method: 'pix' as const, coveredCents: 1_000_000, surchargeCents: 0, changeCents: 0 }] };
    expect(buildNfce(source(big)).ok).toBe(false);
    expect(buildNfce(source({ ...big, consumerCpf: '11144477735' })).ok).toBe(true);
    const huge = { items: [{ productId: 'p1', name: 'X', qty: 1, unitPriceCents: 20_000_000, discountCents: 0, totalCents: 20_000_000 }], totalCents: 20_000_000, payments: [{ method: 'pix' as const, coveredCents: 20_000_000, surchargeCents: 0, changeCents: 0 }] };
    expect(buildNfce(source({ ...huge, consumerCpf: '11144477735' })).ok).toBe(false);
  });

  it('lista todos os campos que faltam no cadastro', () => {
    const products = new Map([['p1', { ...PRODUCT, ncm: null, cfop: null, unit: null, goodsOrigin: null, csosn: null }]]);
    const built = buildNfce(source({ products }));
    expect(!built.ok && built.errors[0]).toContain('NCM, CFOP, unidade, origem, CSOSN');
  });

  it('recusa desconto que zera o item e conta que não fecha', () => {
    const items = [{ productId: 'p1', name: 'A', qty: 1, unitPriceCents: 100, discountCents: 100, totalCents: 0 }];
    expect(buildNfce(source({ items, totalCents: 0 })).ok).toBe(false);
    const wrong = buildNfce(source({ totalCents: 5990, payments: [{ method: 'cash', coveredCents: 5990, surchargeCents: 0, changeCents: 0 }] }));
    expect(!wrong.ok && wrong.errors[0]).toContain('não fecham');
  });

  it('texto fiscal tira marcação, controle e acentos fora do Latin-1', () => {
    expect(fiscalText('Película “3D” & <b>cabo</b>\u0007 – ok', 60)).toBe('Película 3D b cabo /b ok');
    expect(fiscalText('a'.repeat(200), 120)).toHaveLength(120);
  });
});

describe('assinatura do aviso (Standard Webhooks)', () => {
  const secret = `whsec_${Buffer.from('segredo-ficticio-de-32-bytes-ok!').toString('base64')}`;
  const body = '{"type":"nota.autorizada","data":{"id":"x"}}';

  it('confere com o HMAC-SHA256 de id.timestamp.corpo com a chave em base64', () => {
    const expected = createHmac('sha256', Buffer.from('segredo-ficticio-de-32-bytes-ok!')).update(`msg_1.1700000000.${body}`).digest('base64');
    expect(signWebhook(secret, 'msg_1', 1700000000, body)).toBe(`v1,${expected}`);
    const headers = { id: 'msg_1', timestamp: '1700000000', signature: `v1,invalida v1,${expected}` };
    expect(verifyWebhook(secret, headers, body, 1700000100)).toBe('ok');
  });

  it('recusa corpo alterado, horário fora da janela e cabeçalho faltando', () => {
    const signature = signWebhook(secret, 'msg_1', 1700000000, body);
    expect(verifyWebhook(secret, { id: 'msg_1', timestamp: '1700000000', signature }, `${body} `, 1700000000)).toBe('bad_signature');
    expect(verifyWebhook(secret, { id: 'msg_2', timestamp: '1700000000', signature }, body, 1700000000)).toBe('bad_signature');
    expect(verifyWebhook(secret, { id: 'msg_1', timestamp: '1700000000', signature }, body, 1700000301)).toBe('stale');
    expect(verifyWebhook(secret, { id: 'msg_1', timestamp: '1700000000', signature }, body, 1699999699)).toBe('stale');
    expect(verifyWebhook(secret, { id: 'msg_1', timestamp: null, signature }, body, 1700000000)).toBe('missing');
    expect(verifyWebhook(secret, { id: 'msg_1', timestamp: '17e8', signature }, body, 1700000000)).toBe('missing');
  });
});
