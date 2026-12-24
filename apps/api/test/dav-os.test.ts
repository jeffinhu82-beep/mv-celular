import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FiscalPlatformConfig, PafPlatformConfig } from '../src/config.ts';
import { fiscalRuntime, recordEmissionIntent } from '../src/fiscal/emission.ts';
import { linkFiscalCompany, sendCertificate, sendCsc } from '../src/fiscal/link.ts';
import { settleDav, syncServiceOrderDav } from '../src/services/dav.ts';
import { reservedInOpenOrders } from '../src/services/stock.ts';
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

let motor: FakeMotor;
let t: TestApp;
let admin: Client;
let platform: FiscalPlatformConfig;
let customerId: string;

interface OsLine {
  productId: string | null;
  kind: 'part' | 'service' | 'labor';
  name: string;
  qty: number;
  unitPriceCents: number;
}

async function part(name: string, priceCents: number, stockQty = 20) {
  const created = await createProduct(t.db, { name, priceCents, stockQty });
  return t.db.product.update({ where: { id: created.id }, data: PAF_FIELDS });
}

const asPart = (product: { id: string; name: string; priceCents: number }, qty = 1): OsLine => ({ productId: product.id, kind: 'part', name: product.name, qty, unitPriceCents: product.priceCents });
const labor = (cents: number, name = 'Mao de obra'): OsLine => ({ productId: null, kind: 'labor', name, qty: 1, unitPriceCents: cents });

async function newOs(by: Client = admin) {
  const created = await by.post('/api/service-orders', { customerId, deviceType: 'Celular', brand: 'Marca Ficticia', model: 'Modelo X', reportedIssue: 'Nao liga' });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  return created.body as { id: string; number: string };
}

async function quoteOs(id: string, items: OsLine[], discountCents = 0) {
  const response = await admin.put(`/api/service-orders/${id}/items`, { items, discountCents });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body as { dav: { number: string; status: string; title: string; holdCode: string | null } | null };
}

async function column(stageType: string) {
  return t.db.kanbanColumn.findFirstOrThrow({ where: { stageType: stageType as 'ready', archived: false }, orderBy: { order: 'asc' } });
}

async function moveTo(id: string, stageType: string, reason?: string) {
  const target = await column(stageType);
  return admin.post(`/api/service-orders/${id}/move`, { columnId: target.id, ...(reason ? { reason } : {}) });
}

async function approve(id: string) {
  const response = await admin.post(`/api/service-orders/${id}/approval`, { decision: 'approved', by: 'Cliente Ficticio', channel: 'presencial' });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
}

async function deposit(id: string, amountCents: number) {
  const response = await admin.post(`/api/service-orders/${id}/deposit`, { payments: [{ method: 'pix', amountCents }] });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
}

async function deliver(id: string, payments: { method: string; amountCents: number }[]) {
  expect((await moveTo(id, 'ready')).status).toBe(200);
  const response = await admin.post(`/api/service-orders/${id}/deliver`, { payments });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body as { delivery: { saleId: string | null } };
}

const davOf = (serviceOrderId: string) => t.db.dav.findUniqueOrThrow({ where: { serviceOrderId }, include: { items: { orderBy: { position: 'asc' } }, changes: { orderBy: [{ at: 'asc' }, { createdAt: 'asc' }] } } });

beforeAll(async () => {
  motor = await startFakeMotor();
  platform = { motorUrl: motor.url, integratorToken: INTEGRATOR_TOKEN, webhookUrlTemplate: 'https://{slug}.loja.test/api/fiscal/webhook', productionAllowed: false, timeoutMs: 400, paf: TEST_PAF, davAutoEmission: false };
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
  customerId = (await t.db.customer.create({ data: { name: 'Cliente Ficticio da OS', phoneE164: '+5511987650002', cpf: '11144477735' } })).id;
  await t.db.kanbanColumn.updateMany({ data: { requiredFields: [] } });
});

afterAll(async () => {
  await t.app.close();
  await motor.close();
});

describe('OS com itens no DAV (Ato DIAT 54/2026, Anexo II, Req. V)', () => {
  it('o orçamento da OS emite o DAV na mesma numeração do balcão, separa peça de mão de obra e só reserva o estoque', async () => {
    const screen = await part('Tela OS DAV', 18000, 5);
    const quote = await admin.post('/api/quotes', { items: [item(screen)] });
    expect(quote.status, JSON.stringify(quote.body)).toBe(200);
    const counterDav = Number(quote.body.dav.number);

    const os = await newOs();
    const saved = await quoteOs(os.id, [asPart(screen, 2), labor(9000)]);
    expect(saved.dav).toMatchObject({ number: String(counterDav + 1).padStart(10, '0'), status: 'open', title: 'ORDEM DE SERVIÇO', holdCode: null });

    const dav = await davOf(os.id);
    expect(dav).toMatchObject({ saleId: null, subtotalCents: 45000, discountCents: 0, totalCents: 45000, customerDocument: '11144477735', status: 'open' });
    expect(dav.items.map((row) => [row.kind, row.productId, row.code, row.qty, row.netCents, row.icmsCst])).toEqual([
      ['part', screen.id, String(screen.code), 2, 36000, '00'],
      ['labor', null, null, 1, 9000, null],
    ]);
    expect((await t.db.product.findUniqueOrThrow({ where: { id: screen.id } })).stockQty).toBe(5);
    expect(await t.db.stockMovement.count({ where: { productId: screen.id } })).toBe(0);
    expect((await reservedInOpenOrders(t.db, [screen.id])).get(screen.id)).toBe(2);

    const log = await t.db.auditLog.findFirstOrThrow({ where: { entityId: os.id, action: 'os.quote_updated' }, orderBy: { createdAt: 'desc' } });
    expect(log.after).toMatchObject({ dav: dav.number, davIssued: true });
  });

  it('editar o orçamento revisa o mesmo DAV (D6 com A, I, E) e repetir o mesmo orçamento não gera log', async () => {
    const battery = await part('Bateria OS DAV', 12000);
    const connector = await part('Conector OS DAV', 3000);
    const os = await newOs();
    await quoteOs(os.id, [asPart(battery), labor(8000)]);
    const before = await davOf(os.id);

    t.clock.set('2026-11-26T14:10:05Z');
    const revised = await quoteOs(os.id, [asPart(battery, 2), asPart(connector)], 1000);
    expect(revised.dav!.number).toBe(before.number);
    await quoteOs(os.id, [asPart(battery, 2), asPart(connector)], 1000);
    t.clock.set(START);

    expect(await t.db.dav.count({ where: { serviceOrderId: os.id } })).toBe(1);
    const dav = await davOf(os.id);
    expect(dav).toMatchObject({ subtotalCents: 27000, discountCents: 1000, totalCents: 26000 });
    expect(dav.changes.map((change) => [change.kind, change.description, change.qty])).toEqual([
      ['A', 'Bateria OS DAV', 1],
      ['I', 'Conector OS DAV', 1],
      ['E', 'Mao de obra', 1],
    ]);
    expect(dav.items.map((row) => [row.description, row.cancelled])).toEqual([
      ['Bateria OS DAV', false],
      ['Mao de obra', true],
      ['Conector OS DAV', false],
    ]);
  });

  it('OS antiga, com itens de antes do Menu Fiscal, não ganha DAV retroativo e segue igual', async () => {
    const deps = await t.storeDeps();
    const fiscal = deps.config.fiscal as { paf: PafPlatformConfig | null };
    const glass = await part('Vidro OS antiga', 5000);
    fiscal.paf = null;
    const os = await newOs();
    await quoteOs(os.id, [asPart(glass)]);
    fiscal.paf = TEST_PAF;

    const edited = await quoteOs(os.id, [asPart(glass, 2)]);
    expect(edited.dav).toBeNull();
    await approve(os.id);
    const delivered = await deliver(os.id, [{ method: 'cash', amountCents: 10000 }]);
    expect(delivered.delivery.saleId).not.toBeNull();
    expect(await t.db.dav.count({ where: { OR: [{ serviceOrderId: os.id }, { saleId: delivered.delivery.saleId! }] } })).toBe(0);
  });

  it('dois lançamentos ao mesmo tempo criam um DAV só', async () => {
    const chip = await part('Chip OS concorrente', 2000);
    const os = await newOs();
    const results = await Promise.all([
      admin.put(`/api/service-orders/${os.id}/items`, { items: [asPart(chip)], discountCents: 0 }),
      admin.put(`/api/service-orders/${os.id}/items`, { items: [asPart(chip, 2)], discountCents: 0 }),
    ]);
    expect(results.map((result) => result.status)).toEqual([200, 200]);
    expect(await t.db.dav.count({ where: { serviceOrderId: os.id } })).toBe(1);
    const dav = await davOf(os.id);
    expect(dav.items.filter((row) => !row.cancelled)).toHaveLength(1);
  });

  it('cancelar OS sem pagamento dá baixa motivada no DAV, com quem e quando', async () => {
    const speaker = await part('Alto-falante OS', 4000);
    const os = await newOs();
    await quoteOs(os.id, [asPart(speaker), labor(5000)]);
    const cancelled = await moveTo(os.id, 'cancelled', 'Cliente levou o aparelho sem consertar');
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);

    const adminUser = await t.db.user.findFirstOrThrow({ where: { login: 'admin' } });
    expect(await davOf(os.id)).toMatchObject({ status: 'closed', closedReason: 'OS cancelada: Cliente levou o aparelho sem consertar', closedById: adminUser.id, closedAt: new Date(START), holdCode: null });
    const log = await t.db.auditLog.findFirstOrThrow({ where: { entityId: os.id, action: 'os.cancelled' } });
    expect(log.after).toMatchObject({ davOutcome: 'closed' });
    const event = await t.db.serviceOrderEvent.findFirstOrThrow({ where: { serviceOrderId: os.id, type: 'moved' }, orderBy: { createdAt: 'desc' } });
    expect(event.data).toMatchObject({ reason: 'Cliente levou o aparelho sem consertar' });
  });

  it('desistência com sinal parcial: o DAV não é baixado, fica aberto e retido com a explicação; o estorno é um evento financeiro à parte', async () => {
    const board = await part('Placa OS sinal', 30000);
    const os = await newOs();
    await quoteOs(os.id, [asPart(board), labor(10000)]);
    await deposit(os.id, 4000);
    const original = await t.db.payment.findFirstOrThrow({ where: { serviceOrderId: os.id } });

    const cancelled = await moveTo(os.id, 'cancelled', 'Cliente desistiu');
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    const dav = await davOf(os.id);
    expect(dav).toMatchObject({ status: 'open', holdCode: 'paid_operation', closedAt: null, closedReason: null });
    expect(dav.holdReason).toContain('recebeu pagamento');
    expect(cancelled.body.dav).toMatchObject({ status: 'open', holdCode: 'paid_operation' });

    const after = await t.db.payment.findUniqueOrThrow({ where: { id: original.id } });
    expect({ ...after, reversedAt: null, updatedAt: original.updatedAt }).toEqual({ ...original, updatedAt: original.updatedAt });
    expect(after.reversedAt).toEqual(new Date(START));
    const reversal = await t.db.cashMovement.findFirstOrThrow({ where: { paymentId: original.id, type: 'reversal' } });
    expect(reversal).toMatchObject({ amountCents: 4000, refType: 'ServiceOrder', refId: os.id });
    expect(await t.db.dav.count({ where: { serviceOrderId: os.id } })).toBe(1);
  });

  it('sinal estornado continua contando: OS que já recebeu não tem DAV baixado depois', async () => {
    const cam = await part('Camera OS estorno', 9000);
    const os = await newOs();
    await quoteOs(os.id, [asPart(cam)]);
    await deposit(os.id, 9000);
    await t.db.payment.updateMany({ where: { serviceOrderId: os.id }, data: { reversedAt: new Date(START) } });
    expect((await moveTo(os.id, 'cancelled')).status).toBe(200);
    expect(await davOf(os.id)).toMatchObject({ status: 'open', holdCode: 'paid_operation' });
  });

  it('recusa sem taxa baixa o DAV; recusa com taxa de diagnóstico retém o DAV na entrega, porque houve pagamento', async () => {
    const lens = await part('Lente OS recusa', 7000);
    const free = await newOs();
    await quoteOs(free.id, [asPart(lens), labor(3000)]);
    const refusedFree = await admin.post(`/api/service-orders/${free.id}/approval`, { decision: 'rejected', by: 'Cliente Ficticio', channel: 'telefone' });
    expect(refusedFree.status, JSON.stringify(refusedFree.body)).toBe(200);
    expect(await davOf(free.id)).toMatchObject({ status: 'closed', closedReason: 'Orçamento recusado por Cliente Ficticio' });

    const paid = await newOs();
    await quoteOs(paid.id, [asPart(lens), labor(3000)]);
    const refusedFee = await admin.post(`/api/service-orders/${paid.id}/approval`, { decision: 'rejected', by: 'Cliente Ficticio', channel: 'telefone', diagnosisFeeCents: 2500 });
    expect(refusedFee.status, JSON.stringify(refusedFee.body)).toBe(200);
    expect(await davOf(paid.id)).toMatchObject({ status: 'open', holdCode: null });
    const delivered = await admin.post(`/api/service-orders/${paid.id}/deliver`, { payments: [{ method: 'pix', amountCents: 2500 }] });
    expect(delivered.status, JSON.stringify(delivered.body)).toBe(200);
    const dav = await davOf(paid.id);
    expect(dav).toMatchObject({ status: 'open', saleId: null, holdCode: 'paid_operation' });
    expect(dav.items.filter((row) => !row.cancelled).map((row) => row.description)).toEqual(['Lente OS recusa', 'Mao de obra']);
  });

  it('operação mista com sinal: a entrega liga a venda ao mesmo DAV sem duplicar, baixa o estoque uma vez e não mexe nos pagamentos', async () => {
    const dock = await part('Conector OS mista', 6000, 3);
    const os = await newOs();
    await quoteOs(os.id, [asPart(dock), labor(4000)]);
    await approve(os.id);
    await deposit(os.id, 3000);
    const before = await davOf(os.id);
    const delivered = await deliver(os.id, [{ method: 'cash', amountCents: 7000 }]);
    const saleId = delivered.delivery.saleId!;

    expect(await t.db.dav.count({ where: { OR: [{ serviceOrderId: os.id }, { saleId }] } })).toBe(1);
    const dav = await davOf(os.id);
    expect(dav).toMatchObject({ number: before.number, saleId, status: 'open', totalCents: 10000, holdCode: null });
    expect(dav.changes).toHaveLength(0);
    expect((await t.db.product.findUniqueOrThrow({ where: { id: dock.id } })).stockQty).toBe(2);
    expect(await t.db.stockMovement.count({ where: { productId: dock.id } })).toBe(1);
    const payments = await t.db.payment.findMany({ where: { OR: [{ serviceOrderId: os.id }, { saleId }] }, orderBy: { receivedAt: 'asc' }, select: { amountCents: true, reversedAt: true, saleId: true } });
    expect(payments).toEqual([
      { amountCents: 3000, reversedAt: null, saleId },
      { amountCents: 7000, reversedAt: null, saleId },
    ]);
    const sale = await admin.get(`/api/sales/${saleId}`);
    expect(sale.body).toMatchObject({ origin: 'os', totalCents: 10000, paidCents: 10000 });
  });

  it('devolução depois da entrega: a venda volta, o DAV pago fica retido com a explicação e o estoque retorna', async () => {
    const pen = await part('Caneta OS devolucao', 2500, 4);
    const os = await newOs();
    await quoteOs(os.id, [asPart(pen)]);
    await approve(os.id);
    const delivered = await deliver(os.id, [{ method: 'cash', amountCents: 2500 }]);
    const saleId = delivered.delivery.saleId!;
    const returned = await admin.post(`/api/sales/${saleId}/cancel`, { reason: 'Cliente devolveu a peca' });
    expect(returned.status, JSON.stringify(returned.body)).toBe(200);
    expect(await davOf(os.id)).toMatchObject({ status: 'open', saleId, holdCode: 'paid_operation' });
    expect((await t.db.product.findUniqueOrThrow({ where: { id: pen.id } })).stockQty).toBe(4);
    expect((await t.db.serviceOrder.findUniqueOrThrow({ where: { id: os.id }, include: { column: true } })).column.stageType).toBe('cancelled');
  });

  it('depois do DF-e o DAV não muda mais: nem baixa, nem revisão, nem nova emissão pelo DAV', async () => {
    const glass = await part('Vidro OS DF-e', 4000);
    const os = await newOs();
    await quoteOs(os.id, [asPart(glass)]);
    await approve(os.id);
    const delivered = await deliver(os.id, [{ method: 'cash', amountCents: 4000 }]);
    const saleId = delivered.delivery.saleId!;
    const deps = await t.storeDeps();
    const config = await deps.db.fiscalConfig.findFirstOrThrow();
    await deps.db.$transaction((tx) => recordEmissionIntent(tx, config, { saleId, model: 65, nota: { itens: [] }, createdById: null, at: new Date(START) }));
    const invoiced = await davOf(os.id);
    expect(invoiced).toMatchObject({ status: 'invoiced', invoicedAt: new Date(START) });

    const lines = [{ productId: glass.id, kind: 'part' as const, name: glass.name, qty: 3, unitPriceCents: 4000 }];
    await expect(
      deps.db.$transaction((tx) =>
        syncServiceOrderDav(tx, { serviceOrderId: os.id, customerId, hadItems: true, enabled: true, lines, discountCents: 0, products: new Map([[glass.id, glass]]), now: new Date(START), userId: null }),
      ),
    ).rejects.toMatchObject({ code: 'DAV_LOCKED', statusCode: 409 });
    expect(await deps.db.$transaction((tx) => settleDav(tx, { serviceOrderId: os.id }, { paid: false, reason: 'Teste', userId: null, now: new Date(START) }))).toBeNull();
    expect((await admin.put(`/api/service-orders/${os.id}/items`, { items: lines, discountCents: 0 })).status).toBe(409);
    expect(await davOf(os.id)).toMatchObject({ status: 'invoiced', closedAt: null, holdCode: null, totalCents: 4000, changes: [] });
  });

  it('Teste 35 do roteiro (Ato DIAT 56/2026): DAV de OS com três itens não muda o E2 do Arquivo I', async () => {
    const pieces = [await part('Peca T35 A', 1000, 7), await part('Peca T35 B', 2000, 8), await part('Peca T35 C', 3000, 9)];
    await t.db.product.updateMany({ where: { ncm: null }, data: PAF_FIELDS });
    expect((await admin.post('/api/menu-fiscal/registros', { stockScope: 'total' })).status).toBe(200);
    const before = motor.menuFiscal.posts.at(-1)!.body.estoque;
    const os = await newOs();
    await quoteOs(os.id, [asPart(pieces[0]!), asPart(pieces[1]!, 2), asPart(pieces[2]!, 3), labor(5000)]);
    await approve(os.id);
    expect((await admin.post('/api/menu-fiscal/registros', { stockScope: 'total' })).status).toBe(200);
    expect(motor.menuFiscal.posts.at(-1)!.body.estoque).toEqual(before);
    expect(before!.length).toBeGreaterThanOrEqual(3);
  });

  it('API: a ficha mostra o DAV sem os itens, e só quem cuida das notas roda a rotina dos 180 dias', async () => {
    const os = await newOs();
    const cable = await part('Cabo OS ficha', 1500);
    await quoteOs(os.id, [asPart(cable), labor(2000)]);
    const detail = await admin.get(`/api/service-orders/${os.id}`);
    expect(detail.status).toBe(200);
    const dav = await davOf(os.id);
    expect(detail.body.dav).toMatchObject({ number: dav.number, reference: `#DAV ${dav.number}`, title: 'ORDEM DE SERVIÇO', status: 'open', totalCents: 3500, ageDays: 0, ageState: 'ok', changes: 0 });
    expect(detail.body).not.toHaveProperty('dav.items');

    const tech = await t.login('diego');
    const forbidden = await tech.post('/api/menu-fiscal/davs/aging', {});
    expect(forbidden.status).toBe(403);
  });
});
