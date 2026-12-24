import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FiscalPlatformConfig, PafPlatformConfig } from '../src/config.ts';
import { fiscalRuntime } from '../src/fiscal/emission.ts';
import { linkFiscalCompany, sendCertificate, sendCsc } from '../src/fiscal/link.ts';
import { INTEGRATOR_TOKEN, startFakeMotor, type FakeMotor } from './fake-motor.ts';
import { createProduct, item, STORE_HEADERS, setupTestApp, TEST_PAF, type Client, type TestApp } from './helpers.ts';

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

interface Line {
  productId: string;
  name: string;
  qty: number;
  unitPriceCents: number;
}

async function product(name: string, priceCents: number) {
  const created = await createProduct(t.db, { name, priceCents, stockQty: 50 });
  return t.db.product.update({ where: { id: created.id }, data: PAF_FIELDS });
}

async function quote(items: Line[], extra: Record<string, unknown> = {}) {
  const response = await admin.post('/api/quotes', { items, ...extra });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body as { id: string; quoteNumber: string; dav: { number: string; status: string; title: string } | null };
}

async function convert(quoteId: string, items: Line[], totalCents: number) {
  return admin.post('/api/sales', { quoteId, items, payments: [{ method: 'cash', amountCents: totalCents }] });
}

async function arquivoIII(body: Record<string, unknown>) {
  const response = await t.app.inject({ method: 'POST', url: '/api/menu-fiscal/davs', headers: { ...STORE_HEADERS, cookie: admin.cookie }, payload: body });
  expect(response.statusCode, response.body).toBe(200);
  return { response, sent: motor.menuFiscal.files.at(-1)!.body };
}

const byType = (lines: string[], type: string) => lines.filter((line) => line.startsWith(type));
const field = (line: string, from: number, to: number) => line.slice(from - 1, to);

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
});

afterAll(async () => {
  await t.app.close();
  await motor.close();
});

describe('DAV do orçamento de balcão (Ato DIAT 54/2026, Anexo II, Req. V)', () => {
  it('orçamento na loja com Menu Fiscal vira DAV de 10 dígitos com os itens e o cadastro fiscal de cada um', async () => {
    const film = await product('Película DAV', 4990);
    const charger = await product('Carregador DAV', 1500);
    const created = await quote([{ ...item(film, 3), discount: { mode: 'amount', value: 970 } } as Line, item(charger)], { discount: { mode: 'amount', value: 500 } });
    expect(created.dav).toMatchObject({ number: expect.stringMatching(/^\d{10}$/), status: 'open', title: 'ORÇAMENTO' });

    const dav = await t.db.dav.findUniqueOrThrow({ where: { saleId: created.id }, include: { items: { orderBy: { position: 'asc' } } } });
    expect(dav).toMatchObject({ subtotalCents: 3 * 4990 + 1500, discountCents: 500, totalCents: 3 * 4990 - 970 + 1500 - 500, status: 'open', closedAt: null, invoicedAt: null });
    expect(dav.items).toHaveLength(2);
    expect(dav.items[0]).toMatchObject({ position: 1, code: String(film.code), description: 'Película DAV', qty: 3, unit: 'UN', unitPriceCents: 4990, grossCents: 14970, discountCents: 970, netCents: 14000, icmsCst: '00', icmsRateBps: 1700, ibsCbsClass: '000001', cancelled: false });
    expect(dav.items[1]).toMatchObject({ position: 2, code: String(charger.code), qty: 1, grossCents: 1500, discountCents: 0, netCents: 1500 });
  });

  it('converte uma vez só: o que mudou vira log D6 (A, I, E), o DAV fica associado à nota e o infCpl leva #DAV', async () => {
    const case_ = await product('Capa DAV', 3000);
    const cable = await product('Cabo DAV', 2000);
    const stand = await product('Suporte DAV', 2500);
    const created = await quote([item(case_, 2), item(cable)]);
    t.clock.set('2026-11-26T15:30:45Z');
    const converted = await convert(created.id, [item(case_, 3), item(stand)], 3 * 3000 + 2500);
    expect(converted.status, JSON.stringify(converted.body)).toBe(200);
    expect(converted.body.dav).toMatchObject({ number: created.dav!.number, status: 'invoiced' });

    const dav = await t.db.dav.findUniqueOrThrow({ where: { saleId: created.id }, include: { items: { orderBy: { position: 'asc' } }, changes: { orderBy: { createdAt: 'asc' } } } });
    expect(dav).toMatchObject({ status: 'invoiced', invoicedAt: new Date('2026-11-26T15:30:45Z'), subtotalCents: 11500, totalCents: 11500 });
    expect(dav.items.map((row) => [row.position, row.description, row.qty, row.cancelled])).toEqual([
      [1, 'Capa DAV', 3, false],
      [2, 'Cabo DAV', 1, true],
      [3, 'Suporte DAV', 1, false],
    ]);
    expect(dav.items[2]!.addedAt).toEqual(new Date('2026-11-26T15:30:45Z'));
    expect(dav.changes.map((change) => [change.kind, change.description, change.qty, change.unitPriceCents])).toEqual([
      ['A', 'Capa DAV', 2, 3000],
      ['I', 'Suporte DAV', 1, 2500],
      ['E', 'Cabo DAV', 1, 2000],
    ]);

    const emission = await t.db.fiscalEmission.findFirstOrThrow({ where: { saleId: created.id } });
    const nota = (emission.request as { nota: { informacoesComplementares: string } }).nota;
    expect(nota.informacoesComplementares).toBe(`Venda ${converted.body.number} #DAV ${created.dav!.number}`);

    const again = await convert(created.id, [item(case_, 3), item(stand)], 11500);
    expect(again.status).toBe(409);
    expect(again.body.error.message).toContain('já foi convertido');
    expect(await t.db.davChange.count({ where: { davId: dav.id } })).toBe(3);
    t.clock.set(START);
  });

  it('baixa do orçamento exige motivo e guarda o DAV como baixado; depois disso não converte', async () => {
    const glass = await product('Vidro DAV', 1800);
    const created = await quote([item(glass)]);
    const withoutReason = await admin.post(`/api/sales/${created.id}/cancel`, { reason: '' });
    expect(withoutReason.status).toBe(400);
    expect((await t.db.dav.findUniqueOrThrow({ where: { saleId: created.id } })).status).toBe('open');

    const closed = await admin.post(`/api/sales/${created.id}/cancel`, { reason: 'Cliente desistiu da compra' });
    expect(closed.status).toBe(200);
    expect(closed.body.dav).toMatchObject({ status: 'closed', closedReason: 'Cliente desistiu da compra' });
    const adminUser = await t.db.user.findFirstOrThrow({ where: { login: 'admin' } });
    expect(await t.db.dav.findUniqueOrThrow({ where: { saleId: created.id } })).toMatchObject({ status: 'closed', closedById: adminUser.id, closedAt: new Date(START) });
    const log = await t.db.auditLog.findFirstOrThrow({ where: { entityId: created.id, action: 'quote.cancelled' } });
    expect(log.after).toMatchObject({ dav: created.dav!.number, reason: 'Cliente desistiu da compra' });

    const late = await convert(created.id, [item(glass)], 1800);
    expect(late.status).toBe(409);
    expect((await t.db.dav.findUniqueOrThrow({ where: { saleId: created.id } })).status).toBe('closed');
  });

  it('orçamento de antes do Menu Fiscal não ganha DAV inventado: converte e cancela como sempre', async () => {
    const deps = await t.storeDeps();
    const fiscal = deps.config.fiscal as { paf: PafPlatformConfig | null };
    const glass = await product('Vidro antigo', 1200);
    fiscal.paf = null;
    const old = await quote([item(glass)]);
    const dropped = await quote([item(glass)]);
    fiscal.paf = TEST_PAF;
    expect(old.dav).toBeNull();
    expect(await t.db.dav.count({ where: { saleId: { in: [old.id, dropped.id] } } })).toBe(0);

    const converted = await convert(old.id, [item(glass, 2)], 2400);
    expect(converted.status, JSON.stringify(converted.body)).toBe(200);
    expect(converted.body.dav).toBeNull();
    const emission = await t.db.fiscalEmission.findFirstOrThrow({ where: { saleId: old.id } });
    expect((emission.request as { nota: { informacoesComplementares: string } }).nota.informacoesComplementares).toBe(`Venda ${converted.body.number}`);

    const cancelled = await admin.post(`/api/sales/${dropped.id}/cancel`, { reason: 'Orçamento antigo vencido' });
    expect(cancelled.status).toBe(200);
    expect(await t.db.dav.count({ where: { saleId: { in: [old.id, dropped.id] } } })).toBe(0);
  });

  it('DAV não se exclui: não há rota para isso e o banco recusa apagar o DAV ou o orçamento dele', async () => {
    const pen = await product('Caneta DAV', 900);
    const created = await quote([item(pen)]);
    const dav = await t.db.dav.findUniqueOrThrow({ where: { saleId: created.id } });

    const viaApi = await t.app.inject({ method: 'DELETE', url: `/api/sales/${created.id}`, headers: { ...STORE_HEADERS, cookie: admin.cookie } });
    expect(viaApi.statusCode).toBe(404);
    await expect(t.db.dav.delete({ where: { id: dav.id } })).rejects.toThrow();
    await expect(t.db.sale.delete({ where: { id: created.id } })).rejects.toThrow();
    expect(await t.db.dav.findUnique({ where: { id: dav.id } })).not.toBeNull();
    expect(await t.db.davItem.count({ where: { davId: dav.id } })).toBe(1);
  });

  it('Arquivo III bate com a base: D1 a D6, filtro por situação e período, e o motor assina com o A1 da loja', async () => {
    const { response, sent } = await arquivoIII({ status: 'all' });
    expect(response.headers['content-type']).toContain('application/xml');
    expect(response.headers['content-disposition']).toBe('attachment; filename="controle-dos-dav-todos-inicio-a-hoje.xml"');
    expect(sent).toMatchObject({ arquivo: 'III', arquiteturaBanco: 'nuvem', arquiteturaSistema: 'nuvem' });
    const lines = sent.registros;
    expect(lines.slice(0, 3).map((line) => line.slice(0, 2))).toEqual(['D1', 'D2', 'D3']);
    expect(field(lines[0]!, 3, 16)).toBe('11222333000181');
    expect(field(lines[0]!, 17, 30).trim()).toBe('123456789');
    expect(field(lines[0]!, 45, 94).trim()).toBe('LOJA FICTICIA DE TESTE LTDA');
    expect(field(lines[1]!, 3, 16)).toBe(TEST_PAF.developer.cnpj);
    expect(field(lines[2]!, 3, 52).trim()).toBe(TEST_PAF.name);
    expect(field(lines[2]!, 53, 62).trim()).toBe(TEST_PAF.version);
    const types = lines.map((line) => line.slice(0, 2));
    expect([...types].sort()).toEqual(types);

    const davs = await t.db.dav.findMany({ orderBy: { number: 'asc' }, include: { items: true, changes: true } });
    const d4 = byType(lines, 'D4');
    expect(d4).toHaveLength(davs.length);
    const letter = { open: 'A', closed: 'B', invoiced: 'E' } as const;
    d4.forEach((line, index) => {
      const dav = davs[index]!;
      expect(line).toHaveLength(170);
      expect(field(line, 3, 15).trim()).toBe(dav.number);
      expect(Number(field(line, 74, 87))).toBe(dav.subtotalCents);
      expect(Number(field(line, 88, 101))).toBe(dav.discountCents);
      expect(Number(field(line, 102, 115))).toBe(dav.totalCents);
      expect(field(line, 170, 170)).toBe(letter[dav.status]);
    });
    const d5 = byType(lines, 'D5');
    expect(d5).toHaveLength(davs.reduce((sum, dav) => sum + dav.items.length, 0));
    expect(d5.filter((line) => field(line, 223, 223) === 'S')).toHaveLength(davs.reduce((sum, dav) => sum + dav.items.filter((row) => row.cancelled).length, 0));
    for (const dav of davs) {
      const items = d5.filter((line) => field(line, 3, 15).trim() === dav.number);
      expect(items.reduce((sum, line) => sum + (field(line, 223, 223) === 'N' ? Number(field(line, 158, 171)) : 0), 0)).toBe(dav.subtotalCents);
    }
    const d6 = byType(lines, 'D6');
    expect(d6.map((line) => [field(line, 16, 23), field(line, 24, 29), field(line, 177, 177)])).toEqual([
      ['20261126', '123045', 'A'],
      ['20261126', '123045', 'I'],
      ['20261126', '123045', 'E'],
    ]);
    expect(lines.every((line) => /^[\x20-\x7E]+$/.test(line))).toBe(true);

    for (const status of ['open', 'closed', 'invoiced'] as const) {
      const filtered = byType((await arquivoIII({ status })).sent.registros, 'D4');
      expect(filtered).toHaveLength(davs.filter((dav) => dav.status === status).length);
      expect(filtered.every((line) => field(line, 170, 170) === letter[status])).toBe(true);
    }
    const empty = await arquivoIII({ from: '2026-11-01', to: '2026-11-25', status: 'all' });
    expect(empty.sent.registros.map((line) => line.slice(0, 2))).toEqual(['D1', 'D2', 'D3']);
    const day = await arquivoIII({ from: '2026-11-26', to: '2026-11-26', status: 'all' });
    expect(byType(day.sent.registros, 'D4')).toHaveLength(davs.length);
    const log = await t.db.auditLog.findFirstOrThrow({ where: { action: 'fiscal.menu_fiscal_file' }, orderBy: { createdAt: 'desc' } });
    expect(log.after).toMatchObject({ arquivo: 'III', de: '2026-11-26', ate: '2026-11-26', situacao: 'all', D4: davs.length });
  });

  it('OS com itens vira DAV de ORDEM DE SERVIÇO; o sinal fica fora do DAV, intacto, e o Arquivo III traz peça e mão de obra', async () => {
    const davs = await t.db.dav.count();
    const screen = await product('Tela de OS ficticia', 15000);
    const customer = await t.db.customer.create({ data: { name: 'Cliente da OS', phoneE164: '+5511987650001' } });
    const created = await admin.post('/api/service-orders', { customerId: customer.id, deviceType: 'Celular', brand: 'Marca Ficticia', model: 'Modelo X', reportedIssue: 'Tela quebrada' });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const order = created.body as { id: string; number: string };
    const items = [
      { productId: screen.id, kind: 'part', name: screen.name, qty: 1, unitPriceCents: 15000 },
      { productId: null, kind: 'labor', name: 'Mao de obra', qty: 1, unitPriceCents: 10000 },
    ];
    const quoted = await admin.put(`/api/service-orders/${order.id}/items`, { items, discountCents: 0 });
    expect(quoted.status, JSON.stringify(quoted.body)).toBe(200);
    const deposit = await admin.post(`/api/service-orders/${order.id}/deposit`, { payments: [{ method: 'pix', amountCents: 5000 }] });
    expect(deposit.status, JSON.stringify(deposit.body)).toBe(200);
    expect(deposit.body).toMatchObject({ depositCents: 5000, balanceCents: 20000, dav: { title: 'ORDEM DE SERVIÇO', status: 'open', totalCents: 25000 } });

    expect(await t.db.dav.count()).toBe(davs + 1);
    const dav = await t.db.dav.findUniqueOrThrow({ where: { serviceOrderId: order.id }, include: { items: { orderBy: { position: 'asc' } }, changes: true } });
    expect(dav).toMatchObject({ saleId: null, title: 'ORDEM DE SERVIÇO', subtotalCents: 25000, totalCents: 25000, customerName: 'Cliente da OS' });
    expect(dav.items.map((row) => [row.kind, row.code, row.description])).toEqual([
      ['part', String(screen.code), 'Tela de OS ficticia'],
      ['labor', null, 'Mao de obra'],
    ]);
    expect(dav.changes).toHaveLength(0);
    expect(await t.db.payment.findMany({ where: { serviceOrderId: order.id }, select: { method: true, amountCents: true, saleId: true } })).toEqual([{ method: 'pix', amountCents: 5000, saleId: null }]);

    const { sent } = await arquivoIII({ status: 'open' });
    const d4 = byType(sent.registros, 'D4').find((line) => field(line, 3, 15).trim() === dav.number)!;
    expect(field(d4, 24, 53).trim()).toBe('ORDEM DE SERVICO');
    expect(Number(field(d4, 102, 115))).toBe(25000);
    const d5 = byType(sent.registros, 'D5').filter((line) => field(line, 3, 15).trim() === dav.number);
    expect(d5).toHaveLength(2);
    expect(field(d5[1]!, 27, 40).trim()).toBe('');
    expect(sent.registros.some((line) => line.includes('5000') && line.startsWith('D4') && field(line, 3, 15).trim() === dav.number && Number(field(line, 102, 115)) === 5000)).toBe(false);
  });

  it('DAV aberto há mais de 180 dias aparece no aviso do Menu Fiscal, e nenhuma nota sai sozinha', async () => {
    const emissions = await t.db.fiscalEmission.count();
    const before = await admin.get('/api/menu-fiscal');
    expect(before.body.overdueDavs).toEqual({ total: 0, items: [] });
    t.clock.set('2027-05-26T13:00:00Z');
    const after = await (await t.login('admin')).get('/api/menu-fiscal');
    expect(after.status, JSON.stringify(after.body)).toBe(200);
    const open = await t.db.dav.findMany({ where: { status: 'open' }, orderBy: { number: 'asc' } });
    expect(open.length).toBeGreaterThan(0);
    expect(after.body.overdueDavs.total).toBe(open.length);
    expect(after.body.overdueDavs.items.map((row: { number: string }) => row.number)).toEqual(open.map((dav) => dav.number));
    expect(await t.db.fiscalEmission.count()).toBe(emissions);
    t.clock.set(START);
    admin = await t.login('admin');
  });
});
