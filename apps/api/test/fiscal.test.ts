import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FiscalPlatformConfig } from '../src/config.ts';
import { fiscalRuntime, pauseFiscal, sweepFiscal } from '../src/fiscal/emission.ts';
import { changeEnvironment, linkFiscalCompany, sendCertificate, sendCsc } from '../src/fiscal/link.ts';
import { INTEGRATOR_TOKEN, startFakeMotor, type FakeMotor, type FakeNote } from './fake-motor.ts';
import { createProduct, item, STORE_HEADERS, setupTestApp, tableCounts, type Client, type TestApp } from './helpers.ts';

const CNPJ = '11222333000181';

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
  nfeSeries: 1,
  pisCofinsCst: '49',
};

const FISCAL_PRODUCT = { ncm: '85176277', cfop: '5102', unit: 'UN', goodsOrigin: 0, csosn: '102' };

let motor: FakeMotor;
let t: TestApp;
let admin: Client;
let cashier: Client;
let platform: FiscalPlatformConfig;

async function fiscalProduct(name: string, priceCents: number, extra: Record<string, unknown> = {}) {
  const product = await createProduct(t.db, { name, priceCents, stockQty: 50 });
  return t.db.product.update({ where: { id: product.id }, data: { ...FISCAL_PRODUCT, sku: `SKU-${product.id.slice(0, 6)}`, ...extra } });
}

async function link() {
  const deps = await t.storeDeps();
  const runtime = fiscalRuntime(deps);
  return linkFiscalCompany({ db: deps.db, secretKey: deps.config.secretEncryptionKey, slug: runtime.slug, platform, webhookUrl: `https://${runtime.slug}.loja.test/api/fiscal/webhook` }, t.clock.now());
}

async function sweep() {
  return sweepFiscal(fiscalRuntime(await t.storeDeps()));
}

function company() {
  return motor.companyByCnpj(CNPJ)!;
}

async function deliver(type: string, note: FakeNote, options: { id?: string; secret?: string; timestamp?: number } = {}) {
  const hook = motor.webhook(note.companyId, type, note, { timestamp: Math.floor(t.clock.now().getTime() / 1000), ...options });
  const response = await t.app.inject({ method: 'POST', url: '/api/fiscal/webhook', headers: { ...STORE_HEADERS, ...hook.headers }, payload: hook.body });
  return { status: response.statusCode, body: response.json() as { ok?: boolean; outcome?: string; error?: { code: string } }, id: hook.id };
}

async function emissionOf(saleId: string) {
  return t.db.fiscalEmission.findFirstOrThrow({ where: { saleId }, orderBy: { attempt: 'desc' }, include: { documents: true } });
}

beforeAll(async () => {
  motor = await startFakeMotor();
  platform = { motorUrl: motor.url, integratorToken: INTEGRATOR_TOKEN, webhookUrlTemplate: 'https://{slug}.loja.test/api/fiscal/webhook', productionAllowed: false, timeoutMs: 400, paf: null, davAutoEmission: false };
  t = await setupTestApp({ config: { fiscal: platform } });
  admin = await t.login('admin');
  cashier = await t.login('ana');
  expect((await cashier.post('/api/cash/open', { openingCents: 10000 })).status).toBe(200);
});

afterAll(async () => {
  await t.app.close();
  await motor.close();
});

describe('emissão desligada', () => {
  it('a venda segue igual, sem nota e sem chamar o emissor', async () => {
    const product = await fiscalProduct('Capinha', 3000);
    const sale = await cashier.post('/api/sales', { items: [item(product)], payments: [{ method: 'cash', amountCents: 3000 }] });
    expect(sale.status).toBe(200);
    expect(sale.body.fiscal).toMatchObject({ situation: 'none', current: null, documents: [] });
    expect(await t.db.fiscalEmission.count()).toBe(0);
    expect(motor.posts).toHaveLength(0);
  });
});

describe('configuração e vínculo', () => {
  it('só quem configura a loja vê e altera os dados fiscais', async () => {
    expect((await cashier.get('/api/fiscal/settings')).status).toBe(403);
    expect((await cashier.put('/api/fiscal/settings', SETTINGS)).status).toBe(403);
    expect((await cashier.put('/api/fiscal/enabled', { enabled: true })).status).toBe(403);
  });

  it('valida CNPJ e campos do emitente', async () => {
    const response = await admin.put('/api/fiscal/settings', { ...SETTINGS, cnpj: '11222333000100', razaoSocial: 'A<B' });
    expect(response.status).toBe(400);
  });

  it('não libera produção sem a liberação da instalação', async () => {
    const response = await admin.put('/api/fiscal/settings', { ...SETTINGS, environment: 'producao' });
    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('PRODUCTION_LOCKED');
  });

  it('salva os dados e não liga sem vínculo com o emissor', async () => {
    const saved = await admin.put('/api/fiscal/settings', SETTINGS);
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ saved: true, cnpj: CNPJ, linked: false, enabled: false, environment: 'homologacao' });
    const enable = await admin.put('/api/fiscal/enabled', { enabled: true });
    expect(enable.status).toBe(422);
    expect(enable.body.error.code).toBe('FISCAL_NOT_LINKED');
  });

  it('vincula pelo servidor com o token de integrador e guarda só os segredos cifrados', async () => {
    const result = await link();
    expect(result.created).toBe(true);
    const fake = company();
    expect(fake.emitente).toMatchObject({ razaoSocial: SETTINGS.razaoSocial, inscricaoEstadual: '123456789', regimeTributario: 'simples_nacional', endereco: { cep: '88010000', uf: 'SC' } });
    expect(fake).toMatchObject({ ambiente: 'homologacao', serie: 1, serieNfce: 1 });
    expect(fake.webhookUrl).toMatch(/^https:\/\/[a-z0-9-]+\.loja\.test\/api\/fiscal\/webhook$/);
    const row = await t.db.fiscalConfig.findFirstOrThrow();
    const stored = JSON.stringify(row);
    expect(stored).not.toContain(fake.key);
    expect(stored).not.toContain(fake.secret!.slice(6));
    expect(row.companyId).toBe(fake.id);
    const view = await admin.get('/api/fiscal/settings');
    expect(view.body.linked).toBe(true);
    expect(JSON.stringify(view.body)).not.toMatch(/mfk_|whsec_|apiKeyEnc|webhookSecretEnc/);
  });

  it('certificado e CSC vão do servidor direto ao emissor', async () => {
    const deps = await t.storeDeps();
    const target = { db: deps.db, secretKey: deps.config.secretEncryptionKey, slug: fiscalRuntime(deps).slug, platform };
    expect(await sendCertificate(target, Buffer.from('pfx-ficticio'), 'senha-ficticia')).toMatchObject({ titular: 'EMPRESA FICTICIA LTDA' });
    await sendCsc(target, { id: '1', token: '0123456789ABCDEF0123' });
    expect(company().certificate).toBe(Buffer.from('pfx-ficticio').toString('base64'));
    expect(company().csc).toEqual({ id: '1', token: '0123456789ABCDEF0123' });
  });

  it('vincular de novo não cria outra empresa nem troca o segredo do webhook', async () => {
    const before = company().secret;
    const result = await link();
    expect(result.created).toBe(false);
    expect(motor.companies.size).toBe(1);
    expect(company().secret).toBe(before);
  });

  it('liga a emissão', async () => {
    const enabled = await admin.put('/api/fiscal/enabled', { enabled: true });
    expect(enabled.status).toBe(200);
    expect(enabled.body.enabled).toBe(true);
    expect((await admin.put('/api/fiscal/settings', { ...SETTINGS, cnpj: '99887766000105' })).status).toBe(409);
  });
});

describe('venda com NFC-e', () => {
  it('recusa antes de gravar quando falta dado fiscal no produto e nada muda', async () => {
    const product = await fiscalProduct('Produto sem NCM', 2000, { ncm: null });
    const before = await tableCounts(t.db);
    const response = await cashier.post('/api/sales', { items: [item(product)], payments: [{ method: 'cash', amountCents: 2000 }] });
    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('FISCAL_INVALID');
    expect(response.body.error.message).toContain('NCM');
    expect(await tableCounts(t.db)).toEqual(before);
    expect(await t.db.fiscalEmission.count()).toBe(0);
  });

  it('recusa item avulso, serviço e venda com saldo em aberto', async () => {
    const service = await t.db.product.create({ data: { type: 'service', name: 'Troca de tela', priceCents: 15000, costCents: 0, tracksStock: false, stockQty: 0, minStock: 0 } });
    const loose = await cashier.post('/api/sales', { items: [{ productId: null, name: 'Avulso', qty: 1, unitPriceCents: 1000 }], payments: [{ method: 'cash', amountCents: 1000 }] });
    expect(loose.status).toBe(422);
    const serviceSale = await cashier.post('/api/sales', { items: [item(service)], payments: [{ method: 'cash', amountCents: 15000 }] });
    expect(serviceSale.status).toBe(422);
    expect(serviceSale.body.error.message).toContain('serviço');
  });

  it('desconto no total é rateado nos itens, troco vai na nota e há um só movimento comercial', async () => {
    const film = await fiscalProduct('Pelicula 3D', 3333);
    const cable = await fiscalProduct('Cabo USB-C', 6667);
    const before = await tableCounts(t.db);
    const sale = await admin.post('/api/sales', {
      requestId: '0b8a3c1e-6d6f-4c1e-9b1a-1f2e3d4c5b6a',
      items: [item(film), item(cable, 2)],
      discount: { mode: 'amount', value: 1000 },
      payments: [{ method: 'cash', amountCents: 17000 }],
      consumerCpf: '111.444.777-35',
    });
    expect(sale.status).toBe(200);
    expect(sale.body.totalCents).toBe(15667);
    expect(sale.body.fiscal).toMatchObject({ situation: 'sending', current: { model: 65, series: 1, number: 1, status: 'enfileirada', printable: false } });
    const after = await tableCounts(t.db);
    expect(after.sales).toBe(before.sales + 1);
    expect(after.payments).toBe(before.payments + 1);
    expect(after.movements).toBe(before.movements + 1);
    expect(after.stockMovements).toBe(before.stockMovements + 2);
    expect(motor.posts).toHaveLength(1);
    const sent = motor.posts[0]!.body as { idIntegracao: string; modelo: number; nota: any };
    const emission = await emissionOf(sale.body.id);
    expect(sent.idIntegracao).toBe(emission.id);
    expect(sent.modelo).toBe(65);
    const discounts = sent.nota.itens.map((entry: any) => entry.descontoCentavos ?? 0);
    expect(discounts.reduce((sum: number, value: number) => sum + value, 0)).toBe(1000);
    const net = sent.nota.itens.reduce((sum: number, entry: any) => sum + Number(entry.quantidade) * entry.valorUnitarioCentavos - (entry.descontoCentavos ?? 0), 0);
    expect(net).toBe(15667);
    expect(sent.nota.pagamentos).toEqual([{ forma: 'dinheiro', valorCentavos: 17000 }]);
    expect(sent.nota.trocoCentavos).toBe(1333);
    expect(sent.nota.destinatario).toEqual({ cpf: '11144477735' });
    expect(sent.nota.itens[0]).toMatchObject({ ncm: '85176277', cfop: '5102', unidade: 'UN', icms: { origem: 0, csosn: '102' }, pis: { cst: '49' }, cofins: { cst: '49' } });
  });

  it('o aviso de autorização assinado atualiza a nota; DANFCE e XML saem sem emitir de novo', async () => {
    const sale = await t.db.sale.findFirstOrThrow({ where: { requestId: '0b8a3c1e-6d6f-4c1e-9b1a-1f2e3d4c5b6a' } });
    const emission = await emissionOf(sale.id);
    const note = motor.authorize(emission.documents[0]!.motorId);
    const delivered = await deliver('nota.autorizada', note);
    expect(delivered).toMatchObject({ status: 200, body: { outcome: 'applied' } });
    const detail = await admin.get(`/api/sales/${sale.id}`);
    expect(detail.body.fiscal).toMatchObject({ situation: 'authorized', current: { status: 'autorizada', protocol: '142260000000001', printable: true, hasXml: true } });
    const documentId = detail.body.fiscal.current.id;
    const postsBefore = motor.posts.length;
    for (let print = 0; print < 2; print += 1) {
      const pdf = await t.app.inject({ method: 'GET', url: `/api/sales/${sale.id}/fiscal/${documentId}/pdf`, headers: { ...STORE_HEADERS, cookie: admin.cookie } });
      expect(pdf.statusCode).toBe(200);
      expect(pdf.headers['content-type']).toBe('application/pdf');
      expect(pdf.body).toContain(note.chave);
    }
    const xml = await t.app.inject({ method: 'GET', url: `/api/sales/${sale.id}/fiscal/${documentId}/xml`, headers: { ...STORE_HEADERS, cookie: admin.cookie } });
    expect(xml.statusCode).toBe(200);
    expect(xml.headers['content-disposition']).toContain('nfce-1-1.xml');
    expect(motor.posts.length).toBe(postsBefore);
  });

  it('evento repetido é ignorado e evento atrasado não volta a situação', async () => {
    const sale = await t.db.sale.findFirstOrThrow({ where: { requestId: '0b8a3c1e-6d6f-4c1e-9b1a-1f2e3d4c5b6a' } });
    const emission = await emissionOf(sale.id);
    const note = motor.notes.get(emission.documents[0]!.motorId)!;
    const first = await deliver('nota.autorizada', note, { id: 'msg_repetida' });
    expect(first.body.outcome).toBe('applied');
    const again = await deliver('nota.autorizada', note, { id: 'msg_repetida' });
    expect(again).toMatchObject({ status: 200, body: { outcome: 'duplicate' } });
    const stale = { ...note, situacao: 'enfileirada' };
    const late = await deliver('nota.bloqueada', stale);
    expect(late.body.outcome).toBe('applied');
    expect((await emissionOf(sale.id)).documents[0]!.status).toBe('autorizada');
    expect(await t.db.fiscalWebhookEvent.count({ where: { id: 'msg_repetida' } })).toBe(1);
  });

  it('assinatura inválida, horário fora da janela e cabeçalho faltando são recusados sem registrar nada', async () => {
    const note = [...motor.notes.values()][0]!;
    const events = await t.db.fiscalWebhookEvent.count();
    expect((await deliver('nota.autorizada', note, { secret: `whsec_${Buffer.from('outro-segredo-qualquer-32-bytes!').toString('base64')}` })).status).toBe(401);
    expect((await deliver('nota.autorizada', note, { timestamp: Math.floor(t.clock.now().getTime() / 1000) - 600 })).status).toBe(401);
    const hook = motor.webhook(note.companyId, 'nota.autorizada', note, { timestamp: Math.floor(t.clock.now().getTime() / 1000) });
    const tampered = await t.app.inject({ method: 'POST', url: '/api/fiscal/webhook', headers: { ...STORE_HEADERS, ...hook.headers }, payload: hook.body.replace('autorizada', 'cancelada') });
    expect(tampered.statusCode).toBe(401);
    const { 'webhook-signature': _signature, ...unsigned } = hook.headers;
    const missing = await t.app.inject({ method: 'POST', url: '/api/fiscal/webhook', headers: { ...STORE_HEADERS, ...unsigned }, payload: hook.body });
    expect(missing.statusCode).toBe(401);
    expect(await t.db.fiscalWebhookEvent.count()).toBe(events);
  });

  it('aviso de nota de outra empresa não muda nada', async () => {
    const note = [...motor.notes.values()][0]!;
    const foreignKey = { ...note, chave: note.chave.replace(CNPJ, '99887766000105') };
    const byKey = await deliver('nota.autorizada', foreignKey);
    expect(byKey.body.outcome).toBe('foreign');
    const unknown = { ...note, id: '00000000-0000-4000-8000-000000000000' };
    const byId = await deliver('nota.autorizada', unknown);
    expect(byId.body.outcome).toBe('foreign');
  });

  it('clique duplo com o mesmo requestId grava uma venda, um pagamento e uma nota', async () => {
    const product = await fiscalProduct('Carregador', 9000);
    const before = await tableCounts(t.db);
    const postsBefore = motor.posts.length;
    const body = { requestId: '5d1f3e7a-2b4c-4d6e-8f0a-1b2c3d4e5f60', items: [item(product)], payments: [{ method: 'pix', amountCents: 9000 }] };
    const [first, second] = await Promise.all([cashier.post('/api/sales', body), cashier.post('/api/sales', body)]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body.id).toBe(second.body.id);
    const third = await cashier.post('/api/sales', body);
    expect(third.body.id).toBe(first.body.id);
    const after = await tableCounts(t.db);
    expect(after.sales).toBe(before.sales + 1);
    expect(after.payments).toBe(before.payments + 1);
    expect(after.stockMovements).toBe(before.stockMovements + 1);
    expect(await t.db.fiscalEmission.count({ where: { saleId: first.body.id } })).toBe(1);
    expect(motor.posts.length).toBe(postsBefore + 1);
    expect((motor.posts.at(-1)!.body as any).nota.pagamentos).toEqual([{ forma: 'pix_estatico', valorCentavos: 9000 }]);
  });

  it('timeout depois do aceite: a varredura acha a nota pelo idIntegracao e não emite outra', async () => {
    const product = await fiscalProduct('Fone', 5000);
    motor.state.mode = 'slow';
    const sale = await cashier.post('/api/sales', { items: [item(product)], payments: [{ method: 'debit', amountCents: 5000 }] });
    motor.state.mode = 'accept';
    expect(sale.status).toBe(200);
    expect(sale.body.fiscal.situation).toBe('sending');
    const emission = await emissionOf(sale.body.id);
    expect(emission).toMatchObject({ state: 'pending', documents: [] });
    expect(emission.sentAt).not.toBeNull();
    expect(motor.noteByIntegration(emission.id)).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, motor.state.slowMs));
    const postsBefore = motor.posts.length;
    t.clock.advanceMinutes(1);
    await sweep();
    const settled = await emissionOf(sale.body.id);
    expect(settled.state).toBe('accepted');
    expect(settled.documents).toHaveLength(1);
    expect(motor.posts.length).toBe(postsBefore);
    expect(motor.noteByIntegration(emission.id)).toHaveLength(1);
  });

  it('emissor fora do ar: a venda fecha e a nota sai depois, numa reinicialização', async () => {
    const product = await fiscalProduct('Suporte veicular', 4000);
    motor.state.mode = 'unavailable';
    const sale = await cashier.post('/api/sales', { items: [item(product)], payments: [{ method: 'credit', amountCents: 4000 }] });
    expect(sale.status).toBe(200);
    expect(sale.body.fiscal.situation).toBe('sending');
    expect(sale.body.fiscal.message).toContain('503');
    motor.state.mode = 'accept';
    const restarted = await setupRestart();
    t.clock.advanceMinutes(1);
    await sweepFiscal(fiscalRuntime(await restarted.storeDeps()));
    const settled = await emissionOf(sale.body.id);
    expect(settled.state).toBe('accepted');
    expect(motor.noteByIntegration(settled.id)).toHaveLength(1);
    await restarted.close();
  });

  it('nota recusada pelo emissor fica visível com o motivo e não repete', async () => {
    const product = await fiscalProduct('Pelicula privacidade', 2500);
    motor.state.mode = 'invalid';
    const sale = await cashier.post('/api/sales', { items: [item(product)], payments: [{ method: 'cash', amountCents: 2500 }] });
    motor.state.mode = 'accept';
    expect(sale.body.fiscal).toMatchObject({ situation: 'refused' });
    expect(sale.body.fiscal.message).toContain('NCM inexistente');
    const posts = motor.posts.length;
    t.clock.advanceMinutes(30);
    await sweep();
    expect(motor.posts.length).toBe(posts);
  });

  it('contingência: a substituta entra na mesma venda e é a nota impressa', async () => {
    const product = await fiscalProduct('Capa silicone', 3500);
    const sale = await cashier.post('/api/sales', { items: [item(product)], payments: [{ method: 'cash', amountCents: 3500 }] });
    const emission = await emissionOf(sale.body.id);
    const substitute = motor.contingency(emission.documents[0]!.motorId);
    const original = motor.notes.get(emission.documents[0]!.motorId)!;
    expect((await deliver('nota.substituida', original)).body.outcome).toBe('applied');
    let detail = await cashier.get(`/api/sales/${sale.body.id}`);
    expect(detail.body.fiscal.situation).toBe('contingency');
    expect(detail.body.fiscal.current).toMatchObject({ contingency: true, printable: true, number: substitute.numero });
    expect(detail.body.fiscal.documents).toHaveLength(2);
    const pdf = await t.app.inject({ method: 'GET', url: `/api/sales/${sale.body.id}/fiscal/${detail.body.fiscal.current.id}/pdf`, headers: { ...STORE_HEADERS, cookie: cashier.cookie } });
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-disposition']).toContain('contingencia');
    motor.authorize(substitute.id);
    t.clock.advanceMinutes(5);
    await sweep();
    detail = await cashier.get(`/api/sales/${sale.body.id}`);
    expect(detail.body.fiscal.situation).toBe('authorized');
    expect(detail.body.fiscal.current.number).toBe(substitute.numero);
  });

  it('documento de outra venda não sai por esta venda', async () => {
    const [first, second] = await t.db.fiscalEmission.findMany({ where: { documents: { some: {} } }, include: { documents: true }, take: 2, orderBy: { createdAt: 'asc' } });
    const response = await t.app.inject({
      method: 'GET',
      url: `/api/sales/${second!.saleId}/fiscal/${first!.documents[0]!.id}/xml`,
      headers: { ...STORE_HEADERS, cookie: admin.cookie },
    });
    expect(response.statusCode).toBe(404);
    const technician = await t.login('diego');
    expect((await technician.get(`/api/sales/${first!.saleId}/fiscal/${first!.documents[0]!.id}/xml`)).status).toBe(403);
  });

  it('com a emissão pausada a venda guarda a intenção sem enviar e a retomada envia', async () => {
    const deps = await t.storeDeps();
    await pauseFiscal(deps.db, 'banco restaurado de backup', t.clock.now());
    const product = await fiscalProduct('Cabo Lightning', 4500);
    const posts = motor.posts.length;
    const sale = await cashier.post('/api/sales', { items: [item(product)], payments: [{ method: 'cash', amountCents: 4500 }] });
    expect(sale.status).toBe(200);
    expect(sale.body.fiscal.situation).toBe('paused');
    expect(motor.posts.length).toBe(posts);
    expect((await admin.put('/api/fiscal/enabled', { enabled: true })).body.error.code).toBe('FISCAL_PAUSED');
    const resumed = await admin.post('/api/fiscal/resume');
    expect(resumed.status).toBe(200);
    expect(resumed.body.pausedReason).toBeNull();
    await sweep();
    expect((await emissionOf(sale.body.id)).state).toBe('accepted');
    expect(motor.posts.length).toBe(posts + 1);
  });

  it('chave do emissor que não abre nesta loja pausa a emissão em vez de enviar', async () => {
    const config = await t.db.fiscalConfig.findFirstOrThrow();
    await t.db.fiscalConfig.update({ where: { id: config.id }, data: { companyId: '7d5c0a8e-0000-4000-8000-000000000001' } });
    const product = await fiscalProduct('Pelicula vidro', 1500);
    const posts = motor.posts.length;
    const sale = await cashier.post('/api/sales', { items: [item(product)], payments: [{ method: 'cash', amountCents: 1500 }] });
    expect(sale.status).toBe(200);
    expect(sale.body.fiscal.situation).toBe('paused');
    expect(motor.posts.length).toBe(posts);
    const paused = await t.db.fiscalConfig.findFirstOrThrow();
    expect(paused.pausedReason).toContain('chave do emissor');
    await t.db.fiscalConfig.update({ where: { id: config.id }, data: { companyId: config.companyId, pausedReason: null, pausedAt: null } });
    await t.db.fiscalEmission.updateMany({ where: { state: 'parked' }, data: { state: 'pending' } });
    await sweep();
  });

  it('desligar a emissão volta a vender sem nota', async () => {
    expect((await admin.put('/api/fiscal/enabled', { enabled: false })).body.enabled).toBe(false);
    const product = await createProduct(t.db, { name: 'Sem cadastro fiscal', priceCents: 1000 });
    const sale = await cashier.post('/api/sales', { items: [item(product)], payments: [{ method: 'cash', amountCents: 1000 }] });
    expect(sale.status).toBe(200);
    expect(sale.body.fiscal.situation).toBe('none');
  });
});

describe('troca de ambiente pelo servidor', () => {
  it('só com a emissão desligada, sem nota pendente e com produção liberada na instalação', async () => {
    const deps = await t.storeDeps();
    const slug = fiscalRuntime(deps).slug;
    const target = { db: deps.db, secretKey: deps.config.secretEncryptionKey, slug, platform, webhookUrl: `https://${slug}.loja.test/api/fiscal/webhook` };
    await expect(changeEnvironment(target, 'producao', t.clock.now())).rejects.toThrow('FISCAL_PRODUCTION_ALLOWED');
    await expect(changeEnvironment({ ...target, platform: { ...platform, productionAllowed: true } }, 'homologacao', t.clock.now())).rejects.toThrow('já está');
    expect((await admin.put('/api/fiscal/enabled', { enabled: true })).status).toBe(200);
    await expect(changeEnvironment({ ...target, platform: { ...platform, productionAllowed: true } }, 'producao', t.clock.now())).rejects.toThrow('Desligue');
    expect((await admin.put('/api/fiscal/enabled', { enabled: false })).status).toBe(200);
    await changeEnvironment({ ...target, platform: { ...platform, productionAllowed: true } }, 'producao', t.clock.now());
    expect(company().ambiente).toBe('producao');
    expect((await admin.put('/api/fiscal/enabled', { enabled: true })).body.error.code).toBe('PRODUCTION_LOCKED');
    await changeEnvironment(target, 'homologacao', t.clock.now());
    expect(company().ambiente).toBe('homologacao');
  });
});

async function setupRestart() {
  const { buildApp } = await import('../src/app.ts');
  const { loadConfig } = await import('../src/config.ts');
  const { testDb } = await import('./helpers.ts');
  const config = loadConfig({ databaseUrl: process.env.TEST_DATABASE_URL!, logger: false, fiscal: platform });
  const built = await buildApp({ config, db: testDb(), clock: t.clock });
  return {
    storeDeps: async () => built.deps,
    close: () => built.app.close(),
  };
}
