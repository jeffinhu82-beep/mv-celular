import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FiscalPlatformConfig } from '../src/config.ts';
import { fiscalRuntime } from '../src/fiscal/emission.ts';
import { linkFiscalCompany, sendCertificate, sendCsc } from '../src/fiscal/link.ts';
import { DAV_AGING_INTERVAL_MS, sweepDavAging } from '../src/fiscal/sweeper.ts';
import { INTEGRATOR_TOKEN, startFakeMotor, type FakeMotor } from './fake-motor.ts';
import { createProduct, item, setupTestApp, TEST_PAF, type Client, type TestApp } from './helpers.ts';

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

const PAF_FIELDS = { ncm: '85176277', cfop: '5102', unit: 'UN', goodsOrigin: 0, csosn: '102', ippt: 'T', icmsCst: '00', icmsRateBps: 1700, ibsCbsCst: '000', ibsCbsClass: '000001', ibsStateRateBps: 10, ibsCityRateBps: 0 };
const START = '2026-11-26T13:00:00Z';
const DAY_180 = '2027-05-25T13:00:00Z';
const DAY_180_LAST_MINUTE = '2027-05-26T02:59:00Z';
const DAY_181 = '2027-05-26T13:00:00Z';
const DAY_150 = '2027-04-25T13:00:00Z';

let motor: FakeMotor;
let t: TestApp;
let admin: Client;
let platform: FiscalPlatformConfig;
let customerId: string;

type Run = { emitted: string[]; reconciled: string[]; reopened: string[]; held: { number: string; code: string }[]; unchanged: string[]; failed: { number: string; error: string }[] };

async function product(name: string, priceCents: number, fiscal = true) {
  const created = await createProduct(t.db, { name, priceCents, stockQty: 30 });
  return fiscal ? t.db.product.update({ where: { id: created.id }, data: PAF_FIELDS }) : created;
}

async function quote(items: ReturnType<typeof item>[]) {
  const response = await admin.post('/api/quotes', { items });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body as { id: string; dav: { number: string } };
}

async function newOs(items: { productId: string | null; kind: string; name: string; qty: number; unitPriceCents: number }[]) {
  const created = await admin.post('/api/service-orders', { customerId, deviceType: 'Celular', brand: 'Marca Ficticia', model: 'Modelo Y', reportedIssue: 'Nao carrega' });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const id = (created.body as { id: string }).id;
  const saved = await admin.put(`/api/service-orders/${id}/items`, { items, discountCents: 0 });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  return { id, dav: (saved.body as { dav: { number: string } }).dav.number };
}

async function readyAndDeliver(id: string, payments: { method: string; amountCents: number }[], allowPending = false) {
  await admin.post(`/api/service-orders/${id}/approval`, { decision: 'approved', by: 'Cliente Ficticio', channel: 'presencial' });
  const ready = await t.db.kanbanColumn.findFirstOrThrow({ where: { stageType: 'ready' }, orderBy: { order: 'asc' } });
  expect((await admin.post(`/api/service-orders/${id}/move`, { columnId: ready.id })).status).toBe(200);
  const delivered = await admin.post(`/api/service-orders/${id}/deliver`, { payments, allowPending });
  expect(delivered.status, JSON.stringify(delivered.body)).toBe(200);
  return (delivered.body as { delivery: { saleId: string } }).delivery.saleId;
}

async function at(when: string) {
  t.clock.set(when);
  admin = await t.login('admin');
}

async function run(expected = 200) {
  const response = await admin.post('/api/menu-fiscal/davs/aging', {});
  expect(response.status, JSON.stringify(response.body)).toBe(expected);
  return response.body as { result: Run; davAging: { overdue: { total: number; items: { number: string; holdCode: string | null }[] }; warning: { total: number; items: { number: string; ageDays: number }[] } } } & { error?: { code: string; message: string } };
}

const davByNumber = (number: string) => t.db.dav.findUniqueOrThrow({ where: { number } });

beforeAll(async () => {
  motor = await startFakeMotor();
  platform = { motorUrl: motor.url, integratorToken: INTEGRATOR_TOKEN, webhookUrlTemplate: 'https://{slug}.loja.test/api/fiscal/webhook', productionAllowed: false, timeoutMs: 400, paf: TEST_PAF, davAutoEmission: true };
  t = await setupTestApp({ config: { fiscal: platform }, now: START });
  admin = await t.login('admin');
  expect((await admin.post('/api/cash/open', { openingCents: 10000 })).status).toBe(200);
  expect((await admin.put('/api/fiscal/settings', SETTINGS)).status).toBe(200);
  const deps = await t.storeDeps();
  const runtime = fiscalRuntime(deps);
  await linkFiscalCompany({ db: deps.db, secretKey: deps.config.secretEncryptionKey, slug: runtime.slug, platform, webhookUrl: `https://${runtime.slug}.loja.test/api/fiscal/webhook` }, t.clock.now());
  const target = { db: deps.db, secretKey: deps.config.secretEncryptionKey, slug: runtime.slug, platform };
  await sendCertificate(target, Buffer.from('pfx-ficticio'), 'senha-ficticia');
  await sendCsc(target, { id: '1', token: '0123456789ABCDEF0123' });
  expect((await admin.put('/api/fiscal/enabled', { enabled: true })).status).toBe(200);
  customerId = (await t.db.customer.create({ data: { name: 'Cliente Ficticio Antigo', phoneE164: '+5511987650003', cpf: '11144477735' } })).id;
  await t.db.kanbanColumn.updateMany({ data: { requiredFields: [] } });
});

beforeEach(() => {
  motor.state.mode = 'accept';
  motor.state.alvo = 'simulador';
});

afterAll(async () => {
  await t.app.close();
  await motor.close();
});

describe('DAV em aberto há mais de 180 dias (Ato DIAT 54/2026, Anexo II, Req. V, § 2º; Ato DIAT 56/2026, Teste 38)', () => {
  let goodsQuote: { id: string; dav: { number: string } };
  let deviceOs: { id: string; dav: string };
  let laborOs: { id: string; dav: string };
  let paidCancelledOs: { id: string; dav: string };
  let pendingOs: { id: string; dav: string; saleId: string };
  let paidGoodsOs: { id: string; dav: string; saleId: string };
  let missingDataQuote: { id: string; dav: { number: string } };

  it('monta a carteira no dia 0: orçamento de mercadoria, OS parada, OS com mão de obra, OS paga e cancelada, OS com saldo, OS de peça paga e orçamento sem dado fiscal', async () => {
    const film = await product('Pelicula 180', 3000);
    const screen = await product('Tela 180', 20000);
    const battery = await product('Bateria 180', 9000);
    const loose = await product('Produto sem NCM 180', 1000, false);
    goodsQuote = await quote([item(film, 2)]);
    deviceOs = await newOs([{ productId: screen.id, kind: 'part', name: screen.name, qty: 1, unitPriceCents: 20000 }]);
    laborOs = await newOs([
      { productId: battery.id, kind: 'part', name: battery.name, qty: 1, unitPriceCents: 9000 },
      { productId: null, kind: 'labor', name: 'Mao de obra 180', qty: 1, unitPriceCents: 6000 },
    ]);
    await readyAndDeliver(laborOs.id, [{ method: 'cash', amountCents: 15000 }]);
    paidCancelledOs = await newOs([{ productId: battery.id, kind: 'part', name: battery.name, qty: 1, unitPriceCents: 9000 }]);
    expect((await admin.post(`/api/service-orders/${paidCancelledOs.id}/deposit`, { payments: [{ method: 'pix', amountCents: 2000 }] })).status).toBe(200);
    const cancelled = await t.db.kanbanColumn.findFirstOrThrow({ where: { stageType: 'cancelled' }, orderBy: { order: 'asc' } });
    expect((await admin.post(`/api/service-orders/${paidCancelledOs.id}/move`, { columnId: cancelled.id, reason: 'Desistiu' })).status).toBe(200);
    const pending = await newOs([{ productId: film.id, kind: 'part', name: film.name, qty: 1, unitPriceCents: 3000 }]);
    pendingOs = { ...pending, saleId: await readyAndDeliver(pending.id, [{ method: 'cash', amountCents: 1000 }], true) };
    const paidGoods = await newOs([{ productId: film.id, kind: 'part', name: film.name, qty: 1, unitPriceCents: 3000 }]);
    paidGoodsOs = { ...paidGoods, saleId: await readyAndDeliver(paidGoods.id, [{ method: 'pix', amountCents: 3000 }]) };
    missingDataQuote = await quote([item(loose)]);

    expect(await t.db.dav.count({ where: { status: 'open' } })).toBe(7);
    expect(await davByNumber(paidCancelledOs.dav)).toMatchObject({ holdCode: 'paid_operation' });
    expect(await t.db.fiscalEmission.count()).toBe(0);
  });

  it('com 150 dias o Menu Fiscal avisa; com 180 dias ainda não é caso de NFC-e automática', async () => {
    await at(DAY_150);
    const view = await admin.get('/api/menu-fiscal');
    expect(view.body.davAging.warning.total).toBe(7);
    expect(view.body.davAging.overdue.total).toBe(0);
    expect(view.body.davAging.autoEmission).toBe(true);
    expect(view.body.davAging.warning.items[0]).toMatchObject({ ageDays: 150 });

    for (const when of [DAY_180, DAY_180_LAST_MINUTE]) {
      await at(when);
      const body = await run();
      expect(body.result).toMatchObject({ emitted: [], held: [], reconciled: [], reopened: [] });
      expect(body.davAging.overdue.total).toBe(0);
      expect(body.davAging.warning.total).toBe(7);
    }
    expect(await t.db.fiscalEmission.count()).toBe(0);
    expect(motor.state.ambienteCalls).toBe(2);
  });

  it('fora do simulador a rotina não roda: emissor oficial, alvo desconhecido, produção ou flag desligada bloqueiam antes de tocar nos DAV', async () => {
    await at(DAY_181);
    motor.state.alvo = 'oficial';
    expect((await run(409)).error).toMatchObject({ code: 'DAV_AUTO_OFFICIAL' });
    motor.state.alvo = 'desconhecido';
    expect((await run(409)).error).toMatchObject({ code: 'DAV_AUTO_OFFICIAL' });
    motor.state.alvo = 'simulador';

    await t.db.fiscalConfig.updateMany({ data: { environment: 'producao' } });
    const calls = motor.state.ambienteCalls;
    expect((await run(409)).error).toMatchObject({ code: 'DAV_AUTO_OFFICIAL' });
    expect(motor.state.ambienteCalls).toBe(calls);
    await t.db.fiscalConfig.updateMany({ data: { environment: 'homologacao' } });

    const deps = await t.storeDeps();
    const fiscal = deps.config.fiscal as { davAutoEmission: boolean };
    fiscal.davAutoEmission = false;
    expect((await run(409)).error).toMatchObject({ code: 'DAV_AUTO_DISABLED' });
    const view = await admin.get('/api/menu-fiscal');
    expect(view.body.davAging.autoEmission).toBe(false);
    fiscal.davAutoEmission = true;

    expect(await t.db.fiscalEmission.count()).toBe(0);
    expect(await t.db.dav.count({ where: { status: 'open', holdCode: { not: null }, NOT: { holdCode: 'paid_operation' } } })).toBe(0);
    const blocked = await t.db.auditLog.findMany({ where: { action: 'dav.aging_run' }, orderBy: { createdAt: 'asc' } });
    expect(blocked.filter((log) => (log.after as { blocked?: string }).blocked).map((log) => (log.after as { blocked: string }).blocked)).toEqual([
      'DAV_AUTO_OFFICIAL',
      'DAV_AUTO_OFFICIAL',
      'DAV_AUTO_OFFICIAL',
      'DAV_AUTO_DISABLED',
    ]);
  });

  it('com 181 dias emite NFC-e no simulador só do que é mercadoria e retém o resto com a explicação, sem supor venda', async () => {
    await at(DAY_181);
    const body = await run();
    expect(body.result.emitted.sort()).toEqual([goodsQuote.dav.number, paidGoodsOs.dav].sort());
    expect(Object.fromEntries(body.result.held.map((row) => [row.number, row.code]))).toEqual({
      [deviceOs.dav]: 'device_in_store',
      [laborOs.dav]: 'service_items',
      [pendingOs.dav]: 'pending_balance',
      [missingDataQuote.dav.number]: 'fiscal_data',
    });
    expect(body.result.unchanged).toEqual([paidCancelledOs.dav]);
    expect(body.result.failed).toEqual([]);

    const quoteEmission = await t.db.fiscalEmission.findFirstOrThrow({ where: { saleId: goodsQuote.id } });
    const nota = (quoteEmission.request as { nota: { pagamentos: unknown[]; informacoesComplementares: string; itens: { quantidade: string }[] } }).nota;
    expect(quoteEmission).toMatchObject({ model: 65, environment: 'homologacao', state: 'accepted' });
    expect(nota.pagamentos).toEqual([{ forma: 'sem_pagamento', valorCentavos: 0 }]);
    expect(nota.informacoesComplementares).toContain(`#DAV ${goodsQuote.dav.number}`);
    expect(nota.informacoesComplementares).toContain('mais de 180 dias');
    expect(nota.itens.map((row) => row.quantidade)).toEqual(['2']);
    expect(await t.db.sale.findUniqueOrThrow({ where: { id: goodsQuote.id } })).toMatchObject({ status: 'quote' });
    expect(await t.db.stockMovement.count({ where: { refType: 'Sale', refId: goodsQuote.id } })).toBe(0);

    const osEmission = await t.db.fiscalEmission.findFirstOrThrow({ where: { saleId: paidGoodsOs.saleId } });
    expect((osEmission.request as { nota: { pagamentos: { forma: string; valorCentavos: number }[] } }).nota.pagamentos).toEqual([{ forma: 'pix_estatico', valorCentavos: 3000 }]);

    for (const number of [goodsQuote.dav.number, paidGoodsOs.dav]) {
      expect(await davByNumber(number)).toMatchObject({ status: 'invoiced', autoEmittedAt: new Date(DAY_181), holdCode: null });
    }
    const device = await davByNumber(deviceOs.dav);
    expect(device).toMatchObject({ status: 'open', holdCode: 'device_in_store' });
    expect(device.holdReason).toContain('não gerou venda');
    expect((await davByNumber(laborOs.dav)).holdReason).toContain('NFS-e');
    expect((await davByNumber(missingDataQuote.dav.number)).holdReason).toContain('NCM');
    expect(await t.db.sale.count({ where: { serviceOrderId: deviceOs.id } })).toBe(0);

    const view = await admin.get('/api/menu-fiscal');
    expect(view.body.davAging.overdue.total).toBe(5);
    expect(view.body.davAging.held.total).toBe(5);
    expect(view.body.overdueDavs.total).toBe(5);
  });

  it('rodar de novo não emite outra nota nem repete a auditoria', async () => {
    const posts = motor.posts.length;
    const audits = await t.db.auditLog.count({ where: { action: { in: ['dav.auto_emitted', 'dav.auto_held'] } } });
    const body = await run();
    expect(body.result.emitted).toEqual([]);
    expect(body.result.held).toHaveLength(4);
    expect(motor.posts.length).toBe(posts);
    expect(await t.db.auditLog.count({ where: { action: { in: ['dav.auto_emitted', 'dav.auto_held'] } } })).toBe(audits);
    expect(await t.db.fiscalEmission.count({ where: { saleId: goodsQuote.id } })).toBe(1);
  });

  it('orçamento com NFC-e automática não converte nem é baixado depois', async () => {
    const film = await t.db.product.findFirstOrThrow({ where: { name: 'Pelicula 180' } });
    const converted = await admin.post('/api/sales', { quoteId: goodsQuote.id, items: [item(film, 2)], payments: [{ method: 'cash', amountCents: 6000 }] });
    expect([409]).toContain(converted.status);
    const cancelled = await admin.post(`/api/sales/${goodsQuote.id}/cancel`, { reason: 'Tentativa de baixa' });
    expect(cancelled.status).toBe(409);
    expect(cancelled.body.error.code).toBe('DAV_LOCKED');
    expect(await davByNumber(goodsQuote.dav.number)).toMatchObject({ status: 'invoiced', closedAt: null });
  });

  it('já emitido por fora: a rotina reconcilia o DAV sem pedir outra nota', async () => {
    await t.db.dav.update({ where: { number: paidGoodsOs.dav }, data: { status: 'open', invoicedAt: null } });
    const posts = motor.posts.length;
    const body = await run();
    expect(body.result.reconciled).toEqual([paidGoodsOs.dav]);
    expect(motor.posts.length).toBe(posts);
    expect(await davByNumber(paidGoodsOs.dav)).toMatchObject({ status: 'invoiced' });
    expect(await t.db.fiscalEmission.count({ where: { saleId: paidGoodsOs.saleId } })).toBe(1);
  });

  it('nota recusada pelo emissor volta o DAV para aberto com o motivo; corrigido o cadastro, a rotina tenta de novo', async () => {
    const loose = await t.db.product.findFirstOrThrow({ where: { name: 'Produto sem NCM 180' } });
    await t.db.product.update({ where: { id: loose.id }, data: PAF_FIELDS });
    motor.state.mode = 'invalid';
    const failed = await run();
    expect(failed.result.emitted).toEqual([missingDataQuote.dav.number]);
    expect(await t.db.fiscalEmission.findFirstOrThrow({ where: { saleId: missingDataQuote.id } })).toMatchObject({ state: 'invalid' });

    const back = await run();
    expect(back.result.reopened).toEqual([missingDataQuote.dav.number]);
    const reopened = await davByNumber(missingDataQuote.dav.number);
    expect(reopened).toMatchObject({ status: 'open', invoicedAt: null, holdCode: 'fiscal_data' });
    expect(reopened.holdReason).toContain('não foi autorizada');
    expect(await t.db.fiscalEmission.count({ where: { saleId: missingDataQuote.id } })).toBe(1);

    const posts = motor.posts.length;
    await sweepDavAging(await t.storeDeps(), new Map(), { info: () => undefined, error: () => undefined });
    expect(motor.posts.length).toBe(posts);
    expect(await davByNumber(missingDataQuote.dav.number)).toMatchObject({ status: 'open', holdCode: 'fiscal_data' });

    motor.state.mode = 'accept';
    const retried = await run();
    expect(retried.result.emitted).toEqual([missingDataQuote.dav.number]);
    expect(await davByNumber(missingDataQuote.dav.number)).toMatchObject({ status: 'invoiced' });
    const attempts = await t.db.fiscalEmission.findMany({ where: { saleId: missingDataQuote.id }, orderBy: { attempt: 'asc' }, select: { attempt: true, state: true } });
    expect(attempts).toEqual([
      { attempt: 1, state: 'invalid' },
      { attempt: 2, state: 'accepted' },
    ]);
  });

  it('emissor fora do ar durante o envio: a nota fica pendente para a varredura e o DAV não volta', async () => {
    const charger = await product('Carregador 180', 4000);
    await at(START);
    const late = await quote([item(charger)]);
    await at(DAY_181);
    motor.state.mode = 'unavailable';
    const body = await run();
    expect(body.result.emitted).toEqual([late.dav.number]);
    expect(await t.db.fiscalEmission.findFirstOrThrow({ where: { saleId: late.id } })).toMatchObject({ state: 'pending' });
    const again = await run();
    expect(again.result.reopened).toEqual([]);
    expect(await davByNumber(late.dav.number)).toMatchObject({ status: 'invoiced' });
  });

  it('duas rodadas ao mesmo tempo emitem uma nota só por DAV', async () => {
    const cable = await product('Cabo 180 concorrente', 2500);
    await at(START);
    const twins = [await quote([item(cable)]), await quote([item(cable, 2)])];
    await at(DAY_181);
    const [first, second] = await Promise.all([run(), run()]);
    const emitted = [...first.result.emitted, ...second.result.emitted].sort();
    expect(emitted).toEqual(twins.map((row) => row.dav.number).sort());
    for (const twin of twins) expect(await t.db.fiscalEmission.count({ where: { saleId: twin.id } })).toBe(1);
  });

  it('OS retida por estar parada perde a retenção quando é entregue, e a rotina seguinte decide de novo', async () => {
    expect(await davByNumber(deviceOs.dav)).toMatchObject({ holdCode: 'device_in_store' });
    const saleId = await readyAndDeliver(deviceOs.id, [{ method: 'pix', amountCents: 20000 }]);
    expect(await davByNumber(deviceOs.dav)).toMatchObject({ status: 'open', saleId, holdCode: null, holdReason: null, heldAt: null });
    const body = await run();
    expect(body.result.emitted).toContain(deviceOs.dav);
    expect(await davByNumber(deviceOs.dav)).toMatchObject({ status: 'invoiced', holdCode: null });
  });

  it('a varredura roda a rotina no máximo uma vez por hora, sem usuário, e só com a flag', async () => {
    const case_ = await product('Capa 180 varredura', 3500);
    await at(START);
    const swept = await quote([item(case_)]);
    await at(DAY_181);
    const deps = await t.storeDeps();
    const lastRun = new Map<string, number>();
    const log = { info: () => undefined, error: () => undefined };
    await sweepDavAging(deps, lastRun, log);
    expect(await davByNumber(swept.dav.number)).toMatchObject({ status: 'invoiced' });
    const audit = await t.db.auditLog.findFirstOrThrow({ where: { action: 'dav.auto_emitted', entityId: (await davByNumber(swept.dav.number)).id } });
    expect(audit.userId).toBeNull();

    const calls = motor.state.ambienteCalls;
    await sweepDavAging(deps, lastRun, log);
    expect(motor.state.ambienteCalls).toBe(calls);
    t.clock.set(new Date(Date.parse(DAY_181) + DAV_AGING_INTERVAL_MS));
    await sweepDavAging(deps, lastRun, log);
    expect(motor.state.ambienteCalls).toBe(calls + 1);
  });
});
