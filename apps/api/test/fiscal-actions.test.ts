import { fiscalModelFor } from '@loja/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FiscalPlatformConfig } from '../src/config.ts';
import { sweepStoreFiscal } from '../src/fiscal/actions.ts';
import { fiscalRuntime, pauseFiscal } from '../src/fiscal/emission.ts';
import { buildFiscalNote } from '../src/fiscal/payload.ts';
import { linkFiscalCompany, sendCertificate, sendCsc } from '../src/fiscal/link.ts';
import { INTEGRATOR_TOKEN, startFakeMotor, type FakeEvent, type FakeMotor, type FakeNote } from './fake-motor.ts';
import { createProduct, item, STORE_HEADERS, setupTestApp, tableCounts, type Client, type TestApp } from './helpers.ts';

const CNPJ = '11222333000181';
const BUYER_CNPJ = '99887766000105';
const CONSUMER_CPF = '11144477735';

const SETTINGS = {
  environment: 'homologacao',
  cnpj: '11.222.333/0001-81',
  razaoSocial: 'LOJA FICTICIA DE TESTE LTDA',
  nomeFantasia: 'Loja Ficticia',
  inscricaoEstadual: '123.456.789',
  regime: 'simples_nacional',
  logradouro: 'Rua das Flores',
  numero: '100',
  bairro: 'Centro',
  codigoMunicipio: '4205407',
  municipio: 'Florianopolis',
  uf: 'SC',
  cep: '88010-000',
  telefone: '48999990000',
  nfceSeries: 1,
  nfeSeries: 2,
  pisCofinsCst: '49',
};

const RECIPIENT = {
  document: '99.887.766/0001-05',
  name: 'EMPRESA COMPRADORA FICTICIA LTDA',
  stateRegistrationIndicator: 'contribuinte',
  stateRegistration: '987654321',
  email: 'compras@exemplo.test',
  finalConsumer: false,
  address: { logradouro: 'Rua Ficticia', numero: '200', bairro: 'Centro', codigoMunicipio: '4205407', municipio: 'Florianopolis', uf: 'SC', cep: '88010-100' },
};

const FISCAL_PRODUCT = { ncm: '85176277', cfop: '5102', unit: 'UN', goodsOrigin: 0, csosn: '102' };
const REASON = 'Cliente desistiu da compra no balcao';

let motor: FakeMotor;
let t: TestApp;
let admin: Client;
let cashier: Client;
let platform: FiscalPlatformConfig;

async function fiscalProduct(name: string, priceCents: number) {
  const product = await createProduct(t.db, { name, priceCents, stockQty: 50 });
  return t.db.product.update({ where: { id: product.id }, data: { ...FISCAL_PRODUCT, sku: `SKU-${product.id.slice(0, 6)}` } });
}

async function deliverEvent(type: string, event: FakeEvent, id?: string) {
  const hook = motor.eventWebhook(motor.notes.get(event.notaId)!.companyId, type, event, { id, timestamp: Math.floor(t.clock.now().getTime() / 1000) });
  const response = await t.app.inject({ method: 'POST', url: '/api/fiscal/webhook', headers: { ...STORE_HEADERS, ...hook.headers }, payload: hook.body });
  return { status: response.statusCode, body: response.json() as { outcome?: string } };
}

async function deliverNote(type: string, note: FakeNote) {
  const hook = motor.webhook(note.companyId, type, note, { timestamp: Math.floor(t.clock.now().getTime() / 1000) });
  const response = await t.app.inject({ method: 'POST', url: '/api/fiscal/webhook', headers: { ...STORE_HEADERS, ...hook.headers }, payload: hook.body });
  return response.statusCode;
}

async function emissionOf(saleId: string) {
  return t.db.fiscalEmission.findFirstOrThrow({ where: { saleId }, orderBy: { attempt: 'desc' }, include: { documents: { include: { events: true } } } });
}

async function noteOf(saleId: string) {
  const emission = await emissionOf(saleId);
  return motor.notes.get(emission.documents.find((document) => document.status !== 'substituida')!.motorId)!;
}

async function sell(price: number, extra: Record<string, unknown> = {}) {
  const product = await fiscalProduct(`Produto ${price}`, price);
  const sale = await cashier.post('/api/sales', { items: [item(product)], payments: [{ method: 'cash', amountCents: price }], ...extra });
  expect(sale.status, JSON.stringify(sale.body)).toBe(200);
  return { sale: sale.body as { id: string; number: string; fiscal: any }, product };
}

async function authorizedSale(price: number, extra: Record<string, unknown> = {}) {
  const sold = await sell(price, extra);
  const note = motor.authorize((await noteOf(sold.sale.id)).id);
  expect(await deliverNote('nota.autorizada', note)).toBe(200);
  return { ...sold, note };
}

async function detail(saleId: string) {
  return (await admin.get(`/api/sales/${saleId}`)).body as { status: string; fiscal: any };
}

async function stockOf(productId: string) {
  return (await t.db.product.findUniqueOrThrow({ where: { id: productId } })).stockQty;
}

beforeAll(async () => {
  motor = await startFakeMotor();
  platform = { motorUrl: motor.url, integratorToken: INTEGRATOR_TOKEN, webhookUrlTemplate: 'https://{slug}.loja.test/api/fiscal/webhook', productionAllowed: false, timeoutMs: 400, paf: null, davAutoEmission: false };
  t = await setupTestApp({ config: { fiscal: platform } });
  admin = await t.login('admin');
  cashier = await t.login('ana');
  expect((await cashier.post('/api/cash/open', { openingCents: 10000 })).status).toBe(200);
  expect((await admin.put('/api/fiscal/settings', SETTINGS)).status).toBe(200);
  const deps = await t.storeDeps();
  const runtime = fiscalRuntime(deps);
  await linkFiscalCompany({ db: deps.db, secretKey: deps.config.secretEncryptionKey, slug: runtime.slug, platform, webhookUrl: `https://${runtime.slug}.loja.test/api/fiscal/webhook` }, t.clock.now());
  const target = { db: deps.db, secretKey: deps.config.secretEncryptionKey, slug: runtime.slug, platform };
  await sendCertificate(target, Buffer.from('pfx-ficticio'), 'senha-ficticia');
  await sendCsc(target, { id: '1', token: '0123456789ABCDEF0123' });
  expect((await admin.put('/api/fiscal/enabled', { enabled: true })).status).toBe(200);
});

afterAll(async () => {
  await t.app.close();
  await motor.close();
});

describe('NF-e (modelo 55) ou NFC-e (modelo 65)', () => {
  it('a regra de escolha: CNPJ vai para NF-e, CPF ou sem destinatário para NFC-e', () => {
    expect(fiscalModelFor(BUYER_CNPJ)).toBe(55);
    expect(fiscalModelFor('12ABC34501DE35')).toBe(55);
    expect(fiscalModelFor(CONSUMER_CPF)).toBe(65);
    expect(fiscalModelFor(null)).toBe(65);
    expect(fiscalModelFor(CONSUMER_CPF, 'contribuinte')).toBe(55);
    expect(fiscalModelFor(CONSUMER_CPF, 'nao_contribuinte')).toBe(65);
    expect(fiscalModelFor(CONSUMER_CPF, 'isento')).toBe(65);
  });

  it('NFC-e recusa comprador com CNPJ; NF-e exige endereço e mesma UF', () => {
    const base = { saleNumber: '1', items: [], products: new Map(), cartDiscountCents: 0, totalCents: 1000, remainingCents: 0, payments: [], pisCofinsCst: '49', finalConsumer: true, issuerUf: 'SC' };
    const nfce = buildFiscalNote({ ...base, model: 65, destinatario: { cnpj: BUYER_CNPJ } });
    expect(nfce.ok ? [] : nfce.errors).toContain('Comprador com CNPJ recebe NF-e (modelo 55), não NFC-e.');
    const noAddress = buildFiscalNote({ ...base, model: 55, destinatario: { cnpj: BUYER_CNPJ } });
    expect(noAddress.ok ? [] : noAddress.errors).toContain('A NF-e precisa do destinatário com endereço completo.');
    const otherState = buildFiscalNote({ ...base, model: 55, destinatario: { cnpj: BUYER_CNPJ, endereco: { ...RECIPIENT.address, cep: '01001000', uf: 'SP' } } });
    expect(otherState.ok ? [] : otherState.errors.join(' ')).toContain('outro estado');
  });

  it('venda para empresa sai como NF-e na série da NF-e, com destinatário completo', async () => {
    const { sale } = await sell(12000, { fiscalRecipient: RECIPIENT });
    expect(sale.fiscal).toMatchObject({ model: 55, current: { model: 55, series: 2, number: 1 } });
    const sent = motor.posts.at(-1)!.body as { modelo: number; nota: any };
    expect(sent.modelo).toBe(55);
    expect(sent.nota.consumidorFinal).toBe(false);
    expect(sent.nota.destinatario).toEqual({
      cnpj: BUYER_CNPJ,
      nome: RECIPIENT.name,
      indicadorIE: 'contribuinte',
      inscricaoEstadual: '987654321',
      email: 'compras@exemplo.test',
      endereco: { logradouro: 'Rua Ficticia', numero: '200', bairro: 'Centro', codigoMunicipio: '4205407', municipio: 'Florianopolis', uf: 'SC', cep: '88010100' },
    });
  });

  it('CPF sem inscrição estadual sai em NFC-e com o CPF e o nome; CPF de produtor com inscrição sai em NF-e', async () => {
    const person = { ...RECIPIENT, document: CONSUMER_CPF, name: 'Maria Ensaio', stateRegistrationIndicator: 'nao_contribuinte', stateRegistration: null, finalConsumer: true };
    const { sale } = await sell(3100, { fiscalRecipient: person });
    expect(sale.fiscal).toMatchObject({ model: 65, current: { model: 65, series: 1 } });
    const sent = motor.posts.at(-1)!.body as { modelo: number; nota: any };
    expect(sent.modelo).toBe(65);
    expect(sent.nota.consumidorFinal).toBe(true);
    expect(sent.nota.destinatario).toEqual({ cpf: CONSUMER_CPF, nome: 'Maria Ensaio' });
    const farmer = { ...person, name: 'Produtor Ensaio', stateRegistrationIndicator: 'contribuinte', stateRegistration: '123456789', finalConsumer: false };
    const { sale: farmerSale } = await sell(3200, { fiscalRecipient: farmer });
    expect(farmerSale.fiscal).toMatchObject({ model: 55 });
    expect((motor.posts.at(-1)!.body as { nota: any }).nota.destinatario).toMatchObject({ cpf: CONSUMER_CPF, indicadorIE: 'contribuinte', inscricaoEstadual: '123456789' });
  });

  it('CPF na nota e destinatário juntos, ou destinatário de outra UF, são recusados sem gravar nada', async () => {
    const product = await fiscalProduct('Cabo', 2000);
    const before = await tableCounts(t.db);
    const both = await cashier.post('/api/sales', { items: [item(product)], payments: [{ method: 'cash', amountCents: 2000 }], consumerCpf: CONSUMER_CPF, fiscalRecipient: RECIPIENT });
    expect(both.status).toBe(422);
    const interstate = await cashier.post('/api/sales', {
      items: [item(product)],
      payments: [{ method: 'cash', amountCents: 2000 }],
      fiscalRecipient: { ...RECIPIENT, address: { ...RECIPIENT.address, uf: 'SP', codigoMunicipio: '3550308', municipio: 'Sao Paulo', cep: '01001-000' } },
    });
    expect(interstate.status).toBe(422);
    expect(interstate.body.error.message).toContain('outro estado');
    const badIe = await cashier.post('/api/sales', { items: [item(product)], payments: [{ method: 'cash', amountCents: 2000 }], fiscalRecipient: { ...RECIPIENT, stateRegistration: null } });
    expect(badIe.status).toBe(400);
    expect(await tableCounts(t.db)).toEqual(before);
  });
});

describe('cancelar a venda com nota', () => {
  it('dentro do prazo: pede o cancelamento da nota, cancela a venda uma vez e fecha quando a SEFAZ registra', async () => {
    const { sale, product, note } = await authorizedSale(5000);
    const stock = await stockOf(product.id);
    const cancelled = await admin.post(`/api/sales/${sale.id}/cancel`, { reason: REASON });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(motor.eventPosts.at(-1)).toMatchObject({ noteId: note.id, path: 'cancelamento' });
    expect((motor.eventPosts.at(-1)!.body as { justificativa: string }).justificativa).toContain(REASON);
    expect(await stockOf(product.id)).toBe(stock + 1);
    const pending = await detail(sale.id);
    expect(pending.status).toBe('cancelled');
    expect(pending.fiscal).toMatchObject({ situation: 'cancelling', current: { status: 'autorizada', events: [{ kind: 'cancelamento', status: 'pendente' }] } });
    const event = motor.registerEvent(motor.eventsOf(note.id)[0]!.id);
    expect(await deliverEvent('cancelamento.registrado', event, 'msg_cancelamento')).toMatchObject({ status: 200, body: { outcome: 'applied' } });
    expect(await deliverEvent('cancelamento.registrado', event, 'msg_cancelamento')).toMatchObject({ status: 200, body: { outcome: 'duplicate' } });
    const done = await detail(sale.id);
    expect(done.fiscal).toMatchObject({ situation: 'cancelled', current: { status: 'cancelada', events: [{ kind: 'cancelamento', status: 'registrado', protocol: '142260000000099' }] } });
    const again = await admin.post(`/api/sales/${sale.id}/cancel`, { reason: REASON });
    expect(again.status).toBe(409);
    expect(await stockOf(product.id)).toBe(stock + 1);
    expect(await t.db.payment.count({ where: { saleId: sale.id, reversedAt: { not: null } } })).toBe(1);
    const trail = await t.db.auditLog.findMany({ where: { entityId: sale.id, action: { in: ['fiscal.cancel_requested', 'sale.cancelled'] } } });
    expect(trail.map((row) => row.action).sort()).toEqual(['fiscal.cancel_requested', 'sale.cancelled']);
  });

  it('prazo vencido: a venda não é cancelada e nada muda; com autorização segue e fica a divergência registrada', async () => {
    const { sale, product, note } = await authorizedSale(6000);
    motor.state.clock += 31 * 60_000;
    const before = await tableCounts(t.db);
    const refused = await admin.post(`/api/sales/${sale.id}/cancel`, { reason: REASON });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('FISCAL_CANCEL_REFUSED');
    expect(refused.body.error.message).toContain('30 minutos');
    expect(await tableCounts(t.db)).toEqual(before);
    expect((await detail(sale.id)).status).toBe('completed');
    const asCashier = await cashier.post(`/api/sales/${sale.id}/cancel`, { reason: REASON, acceptFiscalDivergence: true });
    expect(asCashier.status).toBe(403);
    expect((await detail(sale.id)).status).toBe('completed');
    const approved = await cashier.post(`/api/sales/${sale.id}/cancel`, { reason: REASON, acceptFiscalDivergence: true, approval: { login: 'admin', password: 'loja12345' } });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const view = await detail(sale.id);
    expect(view.status).toBe('cancelled');
    expect(view.fiscal).toMatchObject({ situation: 'divergent', current: { status: 'autorizada', events: [{ kind: 'cancelamento', status: 'recusado' }] } });
    expect(view.fiscal.message).toContain('30 minutos');
    expect(motor.notes.get(note.id)!.situacao).toBe('autorizada');
    const audit = await t.db.auditLog.findFirstOrThrow({ where: { entityId: sale.id, action: 'fiscal.cancel_refused' } });
    expect(audit.approvedById).not.toBeNull();
    expect(await t.db.payment.count({ where: { saleId: sale.id, reversedAt: { not: null } } })).toBe(1);
    expect(await stockOf(product.id)).toBe(50);
  });

  it('SEFAZ rejeita o cancelamento depois: a venda fica cancelada e a nota aparece como divergente, com o motivo', async () => {
    const { sale, note } = await authorizedSale(6500);
    expect((await admin.post(`/api/sales/${sale.id}/cancel`, { reason: REASON })).status).toBe(200);
    const event = motor.rejectEvent(motor.eventsOf(note.id)[0]!.id);
    expect((await deliverEvent('cancelamento.rejeitado', event)).status).toBe(200);
    const view = await detail(sale.id);
    expect(view.status).toBe('cancelled');
    expect(view.fiscal).toMatchObject({ situation: 'divergent', current: { status: 'autorizada', events: [{ kind: 'cancelamento', status: 'rejeitado', sefazCode: '501' }], actions: { cancel: true } } });
    expect(view.fiscal.message).toContain('Prazo de cancelamento');
  });

  it('emissor fora do ar no cancelamento: 503 e a venda continua como estava', async () => {
    const { sale } = await authorizedSale(7000);
    motor.state.eventMode = 'unavailable';
    const before = await tableCounts(t.db);
    const response = await admin.post(`/api/sales/${sale.id}/cancel`, { reason: REASON });
    motor.state.eventMode = 'accept';
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe('FISCAL_UNAVAILABLE');
    expect(await tableCounts(t.db)).toEqual(before);
    expect(await t.db.fiscalEvent.count({ where: { document: { emission: { saleId: sale.id } } } })).toBe(0);
  });

  it('nota ainda a caminho da SEFAZ: pede para esperar e não mexe na venda', async () => {
    const { sale } = await sell(7100);
    const before = await tableCounts(t.db);
    const response = await admin.post(`/api/sales/${sale.id}/cancel`, { reason: REASON });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('FISCAL_IN_FLIGHT');
    expect(await tableCounts(t.db)).toEqual(before);
  });

  it('nota ainda não enviada (emissão pausada): a venda cancela e a nota é retirada da fila', async () => {
    const deps = await t.storeDeps();
    await pauseFiscal(deps.db, 'teste de pausa', t.clock.now());
    const { sale } = await sell(7200);
    expect((await emissionOf(sale.id)).state).toBe('parked');
    const cancelled = await admin.post(`/api/sales/${sale.id}/cancel`, { reason: REASON });
    expect(cancelled.status).toBe(200);
    const emission = await emissionOf(sale.id);
    expect(emission).toMatchObject({ state: 'withdrawn', sentAt: null });
    expect((await detail(sale.id)).fiscal.situation).toBe('withdrawn');
    expect((await admin.post('/api/fiscal/resume', {})).status).toBe(200);
    await sweepStoreFiscal(fiscalRuntime(deps));
    expect(motor.noteByIntegration(emission.id)).toHaveLength(0);
  });

  it('nota rejeitada não impede cancelar a venda', async () => {
    const { sale } = await sell(7300);
    motor.reject((await noteOf(sale.id)).id);
    expect(await deliverNote('nota.rejeitada', await noteOf(sale.id))).toBe(200);
    const response = await admin.post(`/api/sales/${sale.id}/cancel`, { reason: REASON });
    expect(response.status).toBe(200);
  });

  it('contingência ainda não autorizada aceita o pedido de cancelamento', async () => {
    const { sale } = await sell(7400);
    const original = await noteOf(sale.id);
    const substitute = motor.contingency(original.id);
    expect(await deliverNote('nota.substituida', motor.notes.get(original.id)!)).toBe(200);
    const response = await admin.post(`/api/sales/${sale.id}/cancel`, { reason: REASON });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(motor.eventsOf(substitute.id)).toMatchObject([{ tipo: 'cancelamento', situacao: 'pendente' }]);
    expect((await detail(sale.id)).fiscal.situation).toBe('cancelling');
  });
});

describe('ações na nota (fiscal.manage)', () => {
  it('quem não tem a permissão precisa de autorização', async () => {
    const { sale } = await authorizedSale(8000);
    const documentId = (await detail(sale.id)).fiscal.current.id;
    const response = await cashier.post(`/api/sales/${sale.id}/fiscal/${documentId}/cancel`, { justification: REASON });
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('APPROVAL_REQUIRED');
  });

  it('cancelar só a nota e emitir de novo: novo número, mesma venda, um só movimento comercial', async () => {
    const { sale, note } = await authorizedSale(8100);
    const before = await tableCounts(t.db);
    const documentId = (await detail(sale.id)).fiscal.current.id;
    const short = await admin.post(`/api/sales/${sale.id}/fiscal/${documentId}/cancel`, { justification: 'curto' });
    expect(short.status).toBe(400);
    const requested = await admin.post(`/api/sales/${sale.id}/fiscal/${documentId}/cancel`, { justification: 'Nota emitida com o produto errado' });
    expect(requested.status, JSON.stringify(requested.body)).toBe(200);
    expect(requested.body.fiscal).toMatchObject({ situation: 'cancelling', canReissue: false });
    const early = await admin.post(`/api/sales/${sale.id}/fiscal/reissue`, {});
    expect(early.status).toBe(409);
    const event = motor.registerEvent(motor.eventsOf(note.id)[0]!.id);
    expect((await deliverEvent('cancelamento.registrado', event)).status).toBe(200);
    expect((await detail(sale.id)).fiscal).toMatchObject({ situation: 'cancelled', canReissue: true });
    const postsBefore = motor.posts.length;
    const reissued = await admin.post(`/api/sales/${sale.id}/fiscal/reissue`, {});
    expect(reissued.status, JSON.stringify(reissued.body)).toBe(200);
    expect(reissued.body.fiscal).toMatchObject({ attempt: 2, situation: 'sending' });
    expect(motor.posts.length).toBe(postsBefore + 1);
    expect(reissued.body.fiscal.current.number).toBeGreaterThan(note.numero);
    const after = await tableCounts(t.db);
    expect({ ...after, audits: 0 }).toEqual({ ...before, audits: 0 });
    expect(await t.db.auditLog.count({ where: { entityId: sale.id, action: { in: ['fiscal.cancel_requested', 'fiscal.reissued'] } } })).toBe(2);
  });

  it('rejeição recuperável: inutiliza o número e emite de novo', async () => {
    const { sale } = await sell(8200);
    const rejected = motor.reject((await noteOf(sale.id)).id);
    expect(await deliverNote('nota.rejeitada', rejected)).toBe(200);
    const view = await detail(sale.id);
    expect(view.fiscal).toMatchObject({ situation: 'rejected', canReissue: true, current: { actions: { voidNumber: true, correct: false, cancel: false } } });
    const voided = await admin.post(`/api/sales/${sale.id}/fiscal/${view.fiscal.current.id}/void`, { justification: 'Numero rejeitado por NCM inexistente' });
    expect(voided.status, JSON.stringify(voided.body)).toBe(200);
    const event = motor.registerEvent(motor.eventsOf(rejected.id)[0]!.id);
    expect((await deliverEvent('inutilizacao.registrado', event)).status).toBe(200);
    const afterVoid = await detail(sale.id);
    expect(afterVoid.fiscal.current).toMatchObject({ status: 'inutilizada', events: [{ kind: 'inutilizacao', status: 'registrado' }] });
    expect(afterVoid.fiscal.canReissue).toBe(true);
    const reissued = await admin.post(`/api/sales/${sale.id}/fiscal/reissue`, {});
    expect(reissued.status, JSON.stringify(reissued.body)).toBe(200);
    expect(reissued.body.fiscal.attempt).toBe(2);
  });

  it('rejeitada sem inutilizar também pode ser emitida de novo', async () => {
    const { sale } = await sell(8300);
    expect(await deliverNote('nota.rejeitada', motor.reject((await noteOf(sale.id)).id))).toBe(200);
    const reissued = await admin.post(`/api/sales/${sale.id}/fiscal/reissue`, {});
    expect(reissued.status, JSON.stringify(reissued.body)).toBe(200);
    expect(reissued.body.fiscal.attempt).toBe(2);
  });

  it('carta de correção só na NF-e autorizada', async () => {
    const nfce = await authorizedSale(8400);
    const nfceDocument = (await detail(nfce.sale.id)).fiscal.current;
    expect(nfceDocument.actions.correctionLetter).toBe(false);
    const refused = await admin.post(`/api/sales/${nfce.sale.id}/fiscal/${nfceDocument.id}/correction-letter`, { text: 'Corrigir o complemento do endereco do cliente' });
    expect(refused.status).toBe(409);
    const nfe = await authorizedSale(8500, { fiscalRecipient: RECIPIENT });
    const nfeDocument = (await detail(nfe.sale.id)).fiscal.current;
    expect(nfeDocument).toMatchObject({ model: 55, actions: { correctionLetter: true, cancelUntil: null } });
    const letter = await admin.post(`/api/sales/${nfe.sale.id}/fiscal/${nfeDocument.id}/correction-letter`, { text: 'Corrigir o complemento do endereco do destinatario' });
    expect(letter.status, JSON.stringify(letter.body)).toBe(200);
    expect(motor.eventPosts.at(-1)).toMatchObject({ path: 'cartas-correcao', body: { correcao: 'Corrigir o complemento do endereco do destinatario' } });
    expect(letter.body.fiscal.current.events).toMatchObject([{ kind: 'carta_correcao', status: 'pendente' }]);
  });

  it('contingência rejeitada é corrigida e reenviada com a mesma chave', async () => {
    const { sale } = await sell(8600);
    const original = await noteOf(sale.id);
    const substitute = motor.contingency(original.id);
    motor.reject(substitute.id);
    expect(await deliverNote('nota.substituida', motor.notes.get(original.id)!)).toBe(200);
    const view = await detail(sale.id);
    expect(view.fiscal.current).toMatchObject({ contingency: true, status: 'rejeitada', actions: { correct: true, voidNumber: false } });
    expect(view.fiscal.canReissue).toBe(false);
    const fixed = await admin.post(`/api/sales/${sale.id}/fiscal/${view.fiscal.current.id}/correct`, {});
    expect(fixed.status, JSON.stringify(fixed.body)).toBe(200);
    expect(motor.corrections.at(-1)!.noteId).toBe(substitute.id);
    expect(fixed.body.fiscal.current).toMatchObject({ accessKey: substitute.chave, status: 'enfileirada' });
  });

  it('número rejeitado sem inutilizar entra na lista com o prazo do dia 10 do mês seguinte e sai depois de inutilizado', async () => {
    type PendingVoid = { documentId: string; saleId: string; saleNumber: string; model: number; series: number; number: number; deadline: { day: string; state: string } | null; voiding: boolean };
    const pending = async () => {
      const response = await admin.get('/api/fiscal/settings');
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return response.body.pendingVoids as PendingVoid[];
    };
    const at = async (instant: string) => {
      t.clock.set(instant);
      admin = await t.login('admin');
    };
    const start = t.clock.now();
    try {
      const contingencySale = (await sell(8660)).sale;
      const original = await noteOf(contingencySale.id);
      motor.reject(motor.contingency(original.id).id);
      expect(await deliverNote('nota.substituida', motor.notes.get(original.id)!)).toBe(200);
      const contingencyDocument = (await detail(contingencySale.id)).fiscal.current;
      expect(contingencyDocument).toMatchObject({ contingency: true, status: 'rejeitada' });

      const { sale } = await sell(8650);
      const rejected = motor.reject((await noteOf(sale.id)).id);
      expect(await deliverNote('nota.rejeitada', rejected)).toBe(200);
      const document = (await detail(sale.id)).fiscal.current;
      expect(document.actions).toMatchObject({ voidNumber: true, voidUntil: '2027-01-10' });
      expect(contingencyDocument.actions.voidUntil).toBeNull();

      const rows = await pending();
      expect(rows.find((row) => row.documentId === document.id)).toEqual({
        documentId: document.id,
        saleId: sale.id,
        saleNumber: sale.number,
        model: 65,
        series: 1,
        number: rejected.numero,
        deadline: { day: '2027-01-10', state: 'open' },
        voiding: false,
      });
      expect(rows.some((row) => row.documentId === contingencyDocument.id)).toBe(false);
      const listed = await t.db.fiscalDocument.findMany({ where: { id: { in: rows.map((row) => row.documentId) } } });
      expect(listed).toHaveLength(rows.length);
      expect(listed.every((row) => row.status === 'rejeitada' && !row.contingency && row.environment === 'homologacao')).toBe(true);

      const reissued = await admin.post(`/api/sales/${sale.id}/fiscal/reissue`, {});
      expect(reissued.status, JSON.stringify(reissued.body)).toBe(200);
      const previous = (await detail(sale.id)).fiscal.documents.find((row: { id: string }) => row.id === document.id);
      expect(previous.actions).toMatchObject({ voidNumber: true, voidUntil: '2027-01-10' });
      expect((await pending()).some((row) => row.documentId === document.id)).toBe(true);

      await at('2027-01-05T15:00:00Z');
      expect((await pending()).find((row) => row.documentId === document.id)?.deadline).toEqual({ day: '2027-01-10', state: 'due' });
      await at('2027-01-11T02:30:00Z');
      expect((await pending()).find((row) => row.documentId === document.id)?.deadline).toEqual({ day: '2027-01-10', state: 'due' });
      await at('2027-01-11T03:30:00Z');
      expect((await pending()).find((row) => row.documentId === document.id)?.deadline).toEqual({ day: '2027-01-10', state: 'overdue' });

      await t.db.fiscalDocument.update({ where: { id: document.id }, data: { environment: 'producao' } });
      expect((await pending()).some((row) => row.documentId === document.id)).toBe(false);
      await t.db.fiscalDocument.update({ where: { id: document.id }, data: { environment: 'homologacao' } });

      const voided = await admin.post(`/api/sales/${sale.id}/fiscal/${document.id}/void`, { justification: 'Numero rejeitado e nota emitida de novo' });
      expect(voided.status, JSON.stringify(voided.body)).toBe(200);
      expect((await pending()).find((row) => row.documentId === document.id)?.voiding).toBe(true);
      const event = motor.registerEvent(motor.eventsOf(rejected.id)[0]!.id);
      expect((await deliverEvent('inutilizacao.registrado', event)).status).toBe(200);
      expect((await pending()).some((row) => row.documentId === document.id)).toBe(false);
    } finally {
      await at(start.toISOString());
    }
  });

  it('a varredura confere o evento pendente quando o aviso não chega', async () => {
    const { sale, note } = await authorizedSale(8700);
    const documentId = (await detail(sale.id)).fiscal.current.id;
    expect((await admin.post(`/api/sales/${sale.id}/fiscal/${documentId}/cancel`, { justification: 'Nota emitida com o valor errado' })).status).toBe(200);
    motor.registerEvent(motor.eventsOf(note.id)[0]!.id);
    t.clock.advanceMinutes(3);
    const result = await sweepStoreFiscal(fiscalRuntime(await t.storeDeps()));
    expect(result.events).toBeGreaterThanOrEqual(1);
    expect((await detail(sale.id)).fiscal).toMatchObject({ situation: 'cancelled', current: { status: 'cancelada', events: [{ status: 'registrado' }] } });
  });

  it.each([
    ['inutilizacao', 'inutilizada', 8750],
    ['cancelamento_substituicao', 'cancelada', 8760],
  ] as const)('a varredura traz o evento (%s) que resolveu a original da contingência quando o aviso se perde', async (kind, originalStatus, price) => {
    const { sale } = await sell(price);
    const original = await noteOf(sale.id);
    const substitute = motor.contingency(original.id);
    expect(await deliverNote('nota.substituida', motor.notes.get(original.id)!)).toBe(200);
    expect(await deliverNote('nota.autorizada', motor.authorize(substitute.id))).toBe(200);
    motor.resolveOriginal(original.id, kind);
    const runtime = fiscalRuntime(await t.storeDeps());
    t.clock.advanceMinutes(3);
    await sweepStoreFiscal(runtime);
    t.clock.advanceMinutes(3);
    await sweepStoreFiscal(runtime);
    const resolved = await t.db.fiscalDocument.findUniqueOrThrow({ where: { motorId: original.id }, include: { events: true } });
    expect(resolved.status).toBe(originalStatus);
    expect(resolved.events).toMatchObject([{ kind, status: 'registrado', protocol: '142260000000098', requestedById: null }]);
    const view = await detail(sale.id);
    expect(view.status).toBe('completed');
    expect(view.fiscal).toMatchObject({ situation: 'authorized', current: { contingency: true, status: 'autorizada' } });
    expect(await t.db.payment.count({ where: { saleId: sale.id } })).toBe(1);
    expect(await t.db.stockMovement.count({ where: { refId: sale.id } })).toBe(1);
    t.clock.advanceMinutes(3);
    const posts = motor.eventPosts.length;
    await sweepStoreFiscal(runtime);
    expect(motor.eventPosts.length).toBe(posts);
    expect(await t.db.fiscalEvent.count({ where: { documentId: resolved.id } })).toBe(1);
  });

  it('cancelar a venda depois que a nota já foi cancelada só no emissor não cria divergência', async () => {
    const { sale, note } = await authorizedSale(8800);
    const documentId = (await detail(sale.id)).fiscal.current.id;
    expect((await admin.post(`/api/sales/${sale.id}/fiscal/${documentId}/cancel`, { justification: 'Nota emitida com o valor errado' })).status).toBe(200);
    motor.registerEvent(motor.eventsOf(note.id)[0]!.id);
    const response = await admin.post(`/api/sales/${sale.id}/cancel`, { reason: REASON });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect((await detail(sale.id)).fiscal.situation).toBe('cancelled');
  });
});
