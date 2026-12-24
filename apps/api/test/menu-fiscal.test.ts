import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadPaf, type FiscalPlatformConfig } from '../src/config.ts';
import { fiscalRuntime } from '../src/fiscal/emission.ts';
import { MotorClient } from '../src/fiscal/motor.ts';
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

let motor: FakeMotor;
let t: TestApp;
let admin: Client;
let cashier: Client;
let technician: Client;
let platform: FiscalPlatformConfig;

async function download(client: Client, method: 'GET' | 'POST', url: string, body?: unknown) {
  const response = await t.app.inject({ method, url, headers: { ...STORE_HEADERS, cookie: client.cookie }, ...(body === undefined ? {} : { payload: body as object }) });
  return { status: response.statusCode, headers: response.headers, raw: response.rawPayload, text: response.body, json: () => response.json() };
}

function linesOf(xml: string): string[] {
  const content = /<!\[CDATA\[([^\]]*)\]\]>/.exec(xml)![1]!;
  return Buffer.from(content, 'base64').toString('latin1').split('\r\n');
}

async function completeTable() {
  await t.db.product.updateMany({ where: { type: 'product' }, data: PAF_FIELDS });
}

const at = (iso: string) => new Date(iso);

beforeAll(async () => {
  motor = await startFakeMotor();
  platform = { motorUrl: motor.url, integratorToken: INTEGRATOR_TOKEN, webhookUrlTemplate: 'https://{slug}.loja.test/api/fiscal/webhook', productionAllowed: false, timeoutMs: 400, paf: TEST_PAF, davAutoEmission: false };
  t = await setupTestApp({ config: { fiscal: platform } });
  admin = await t.login('admin');
  cashier = await t.login('ana');
  technician = await t.login('diego');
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

describe('Menu Fiscal: identificação e acesso', () => {
  it('qualquer usuário logado abre o Menu Fiscal, sem permissão nem senha extra (Req. VI, caput); sem sessão é 401', async () => {
    const view = await technician.get('/api/menu-fiscal');
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({
      linked: true,
      program: { name: 'ERP ENSAIO SIMULADOR', version: '0.0.1-sim', developer: { cnpj: '99887766000105' }, databaseArchitecture: 'nuvem', systemArchitecture: 'nuvem', cloudProvider: 'PROVEDOR FICTICIO' },
    });
    expect((await t.anonymous.get('/api/menu-fiscal')).status).toBe(401);
    expect((await t.anonymous.post('/api/menu-fiscal/registros', { stockScope: 'total' })).status).toBe(401);
    expect((await t.anonymous.get('/api/menu-fiscal/exportacao?model=65')).status).toBe(401);
  });

  it('a identificação do PAF vem das variáveis da instalação, as mesmas do motor; incompleta ou com arquitetura errada não sobe', () => {
    expect(loadPaf({})).toBeNull();
    const env = {
      PAF_NOME: 'ERP ENSAIO',
      PAF_VERSAO: '1.0',
      PAF_DATA_VERSAO: '2026-12-01',
      PAF_DESENVOLVEDORA_CNPJ: '99887766000105',
      PAF_DESENVOLVEDORA_RAZAO_SOCIAL: 'DESENVOLVEDORA FICTICIA',
      PAF_ARQUITETURA_BANCO: 'local',
      PAF_ARQUITETURA_SISTEMA: 'local',
    };
    expect(loadPaf(env)).toMatchObject({ name: 'ERP ENSAIO', databaseArchitecture: 'local', cloudProvider: null });
    expect(() => loadPaf({ PAF_NOME: 'X' })).toThrow('vão juntos');
    expect(() => loadPaf({ ...env, PAF_DATA_VERSAO: '' })).toThrow('PAF_DATA_VERSAO');
    expect(() => loadPaf({ ...env, PAF_DATA_VERSAO: '01/12/2026' })).toThrow('PAF_DATA_VERSAO');
    expect(() => loadPaf({ ...env, PAF_ARQUITETURA_BANCO: 'vps' })).toThrow('PAF_ARQUITETURA_BANCO');
    expect(() => loadPaf({ ...env, PAF_ARQUITETURA_SISTEMA: 'nuvem' })).toThrow('PAF_PROVEDOR_NUVEM');
  });

  it('sem a identificação do PAF na instalação, o Arquivo I é recusado e nada vai ao motor', async () => {
    const config = t.deps.config.fiscal!;
    const saved = config.paf;
    config.paf = null;
    try {
      const posts = motor.menuFiscal.posts.length;
      const response = await cashier.post('/api/menu-fiscal/registros', { stockScope: 'total' });
      expect(response.status).toBe(409);
      expect(response.body.error.message).toContain('identificação do PAF-NFC-e');
      expect(motor.menuFiscal.posts.length).toBe(posts);
    } finally {
      config.paf = saved;
    }
  });
});

describe('Menu Fiscal: Registros do PAF (Arquivo I)', () => {
  it('produto sem os campos da tabela de mercadorias impede o arquivo e aparece na lista do que completar', async () => {
    const view = await cashier.get('/api/menu-fiscal');
    const total = await t.db.product.count({ where: { type: 'product', active: true } });
    expect(view.body.incompleteProducts.total).toBe(total);
    expect(view.body.incompleteProducts.items[0].missing).toContain('CST do ICMS');
    const posts = motor.menuFiscal.posts.length;
    const response = await cashier.post('/api/menu-fiscal/registros', { stockScope: 'total' });
    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('PAF_INCOMPLETE');
    expect(response.body.error.details.total).toBe(total);
    expect(motor.menuFiscal.posts.length).toBe(posts);
  });

  it('estoque total: P2 de toda mercadoria ativa e E2 das que controlam estoque, assinado pelo motor e baixado como XML', async () => {
    await completeTable();
    const inactive = await createProduct(t.db, { name: 'Produto inativo', priceCents: 100 });
    await t.db.product.update({ where: { id: inactive.id }, data: { ...PAF_FIELDS, active: false } });
    const loose = await createProduct(t.db, { name: 'Sem estoque controlado', priceCents: 100 });
    await t.db.product.update({ where: { id: loose.id }, data: { ...PAF_FIELDS, tracksStock: false } });
    const response = await download(cashier, 'POST', '/api/menu-fiscal/registros', { from: '2026-11-01', to: '2026-11-30', stockScope: 'total' });
    expect(response.status, response.text).toBe(200);
    expect(response.headers['content-type']).toContain('application/xml');
    expect(response.headers['content-disposition']).toBe('attachment; filename="registros-do-paf-2026-11-01-a-2026-11-30.xml"');
    const sent = motor.menuFiscal.posts.at(-1)!.body;
    const active = await t.db.product.findMany({ where: { type: 'product', active: true } });
    expect(sent).toMatchObject({ de: '2026-11-01', ate: '2026-11-30', arquiteturaBanco: 'nuvem', arquiteturaSistema: 'nuvem' });
    expect(sent.mercadorias).toHaveLength(active.length);
    expect(sent.estoque).toHaveLength(active.filter((product) => product.tracksStock).length);
    expect(sent.mercadorias!.every((line) => line.length === 176)).toBe(true);
    expect(sent.estoque!.every((line) => line.length === 151)).toBe(true);
    expect(sent.mercadorias!.some((line) => line.slice(2, 16).trim() === String(inactive.code))).toBe(false);
    expect(sent.estoque!.some((line) => line.slice(2, 16).trim() === String(loose.code))).toBe(false);
    expect(linesOf(response.text)).toEqual([...sent.mercadorias!, ...sent.estoque!]);
    const logged = await t.db.auditLog.findFirst({ where: { action: 'fiscal.menu_fiscal_file' }, orderBy: { createdAt: 'desc' } });
    expect(logged?.after).toMatchObject({ arquivo: 'I', de: '2026-11-01', ate: '2026-11-30', estoque: 'total' });
  });

  it('sem período vai sem datas, e o motor considera tudo (Req. VI, II, a)', async () => {
    const response = await download(technician, 'POST', '/api/menu-fiscal/registros', { stockScope: 'total' });
    expect(response.status).toBe(200);
    const sent = motor.menuFiscal.posts.at(-1)!.body;
    expect(sent.de).toBeUndefined();
    expect(sent.ate).toBeUndefined();
    expect(response.headers['content-disposition']).toContain('registros-do-paf-inicio-a-hoje.xml');
  });

  it('estoque parcial pelo código ou pela descrição; sem mercadoria encontrada é erro no campo', async () => {
    const product = await createProduct(t.db, { name: 'Fone Bluetooth Ensaio', priceCents: 15000, stockQty: 4 });
    const filled = await t.db.product.update({ where: { id: product.id }, data: PAF_FIELDS });
    for (const query of [String(filled.code), 'bluetooth ensaio']) {
      expect((await download(cashier, 'POST', '/api/menu-fiscal/registros', { stockScope: 'partial', stockQuery: query })).status).toBe(200);
      const stock = motor.menuFiscal.posts.at(-1)!.body.estoque!;
      expect(stock).toHaveLength(1);
      expect(stock[0]!.slice(2, 16).trim()).toBe(String(filled.code));
    }
    const numbered = await t.db.product.update({ where: { id: (await createProduct(t.db, { name: `Cabo ${filled.code} metros`, priceCents: 900 })).id }, data: PAF_FIELDS });
    expect((await download(cashier, 'POST', '/api/menu-fiscal/registros', { stockScope: 'partial', stockQuery: String(filled.code) })).status).toBe(200);
    expect(motor.menuFiscal.posts.at(-1)!.body.estoque!.map((line) => line.slice(2, 16).trim())).toEqual([String(filled.code)]);
    expect((await download(cashier, 'POST', '/api/menu-fiscal/registros', { stockScope: 'partial', stockQuery: `${filled.code} metros` })).status).toBe(200);
    expect(motor.menuFiscal.posts.at(-1)!.body.estoque!.map((line) => line.slice(2, 16).trim())).toEqual([String(numbered.code)]);
    const none = await cashier.post('/api/menu-fiscal/registros', { stockScope: 'partial', stockQuery: 'nao existe nada assim' });
    expect(none.status).toBe(400);
    expect(none.body.error.details.issues[0]).toMatchObject({ path: 'stockQuery' });
    const missing = await cashier.post('/api/menu-fiscal/registros', { stockScope: 'partial' });
    expect(missing.status).toBe(400);
    const reversed = await cashier.post('/api/menu-fiscal/registros', { stockScope: 'total', from: '2026-11-30', to: '2026-11-01' });
    expect(reversed.status).toBe(400);
  });

  it('o estoque do E2 é o da abertura do dia: o momento da primeira nota emitida na data (Req. VI, II, b)', async () => {
    const product = await createProduct(t.db, { name: 'Carregador Abertura', priceCents: 5000, stockQty: 0 });
    await t.db.product.update({ where: { id: product.id }, data: PAF_FIELDS });
    const stockLine = async () => {
      expect((await download(cashier, 'POST', '/api/menu-fiscal/registros', { stockScope: 'partial', stockQuery: 'Carregador Abertura' })).status).toBe(200);
      return motor.menuFiscal.posts.at(-1)!.body.estoque![0]!;
    };
    expect((await admin.post('/api/stock/entries', { productId: product.id, qty: 10, unitCostCents: 2000 })).status).toBe(200);
    await t.db.stockMovement.updateMany({ where: { productId: product.id }, data: { createdAt: at('2026-11-26T10:00:00Z') } });
    await t.db.fiscalDocument.updateMany({ data: { createdAt: at('2026-11-20T12:00:00Z') } });
    expect((await stockLine()).slice(122, 151)).toBe('+0000000100002026112620261126');

    const sale = await cashier.post('/api/sales', { items: [item(await t.db.product.findUniqueOrThrow({ where: { id: product.id } }), 3)], payments: [{ method: 'cash', amountCents: 15000 }] });
    expect(sale.status, JSON.stringify(sale.body)).toBe(200);
    await t.db.sale.update({ where: { id: sale.body.id }, data: { createdAt: at('2026-11-26T11:00:00Z') } });
    await t.db.stockMovement.updateMany({ where: { refId: sale.body.id }, data: { createdAt: at('2026-11-26T11:00:00Z') } });
    await t.db.fiscalDocument.updateMany({ where: { emission: { saleId: sale.body.id } }, data: { createdAt: at('2026-11-26T11:00:01Z') } });
    expect((await admin.post('/api/stock/entries', { productId: product.id, qty: 5, unitCostCents: 2000 })).status).toBe(200);
    const late = await t.db.stockMovement.findFirstOrThrow({ where: { productId: product.id, qty: 5 } });
    await t.db.stockMovement.update({ where: { id: late.id }, data: { createdAt: at('2026-11-26T12:00:00Z') } });

    expect((await t.db.product.findUniqueOrThrow({ where: { id: product.id } })).stockQty).toBe(12);
    expect((await stockLine()).slice(122, 151)).toBe('+0000000100002026112620261126');
  });

  it('a nota leva no cProd o mesmo código numérico do P2', async () => {
    const product = await t.db.product.findFirstOrThrow({ where: { name: 'Carregador Abertura' } });
    const sale = motor.posts.at(-1)!.body as { nota: { itens: { codigo: string }[] } };
    expect(sale.nota.itens[0]!.codigo).toBe(String(product.code));
  });

  it('recusas do motor viram mensagens que o operador entende', async () => {
    for (const [mode, status, text] of [
      ['certificado_indisponivel', 409, 'certificado digital A1'],
      ['paf_nao_configurado', 409, 'identificação do PAF-NFC-e'],
      ['periodo_grande_demais', 422, 'período menor'],
    ] as const) {
      motor.menuFiscal.mode = mode;
      const response = await cashier.post('/api/menu-fiscal/registros', { stockScope: 'total' });
      expect(response.status, mode).toBe(status);
      expect(response.body.error.message).toContain(text);
    }
    motor.menuFiscal.mode = 'accept';
  });
});

describe('Menu Fiscal: XML das notas por período e modelo (Req. VI, IX)', () => {
  it('baixa o zip do motor com o modelo e o período pedidos', async () => {
    const response = await download(technician, 'GET', '/api/menu-fiscal/exportacao?model=65&from=2026-11-01&to=2026-11-30');
    expect(response.status, response.text).toBe(200);
    expect(response.headers['content-type']).toBe('application/zip');
    expect(response.headers['x-total-arquivos']).toBe('0');
    expect(response.headers['content-disposition']).toBe('attachment; filename="xml-nfce-2026-11-01-a-2026-11-30.zip"');
    expect(response.raw.subarray(0, 4).toString('latin1')).toBe('PK\x05\x06');
    expect(motor.menuFiscal.exports.at(-1)!.query).toEqual({ modelo: '65', de: '2026-11-01', ate: '2026-11-30' });
    expect((await download(technician, 'GET', '/api/menu-fiscal/exportacao?model=55')).headers['content-disposition']).toContain('xml-nfe-inicio-a-hoje.zip');
    expect(motor.menuFiscal.exports.at(-1)!.query).toEqual({ modelo: '55' });
  });

  it('modelo ou período inválido é recusado antes do motor; período grande demais vem com mensagem', async () => {
    const before = motor.menuFiscal.exports.length;
    expect((await cashier.get('/api/menu-fiscal/exportacao?model=59')).status).toBe(400);
    expect((await cashier.get('/api/menu-fiscal/exportacao?model=65&from=2026-13-01')).status).toBe(400);
    expect((await cashier.get('/api/menu-fiscal/exportacao?model=65&from=2026-11-30&to=2026-11-01')).status).toBe(400);
    expect(motor.menuFiscal.exports.length).toBe(before);
    motor.menuFiscal.mode = 'exportacao_grande_demais';
    const big = await cashier.get('/api/menu-fiscal/exportacao?model=65');
    motor.menuFiscal.mode = 'accept';
    expect(big.status).toBe(422);
    expect(big.body.error.message).toContain('período menor');
  });
});

describe('arquivo do motor em stream', () => {
  it('não chega vazio quando o coletor de lixo passa entre a resposta do motor e o envio ao navegador', async () => {
    const xml = '<menuFiscal><arquivo><![CDATA[U0VNIElORk9STUFDT0VT]]></arquivo></menuFiscal>';
    const server = createServer((_req, res) => res.writeHead(200, { 'content-type': 'application/xml' }).end(xml));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc') as () => void;
    try {
      const client = new MotorClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'token-de-teste');
      const reply = await client.stream('POST', '/v1/menu-fiscal/arquivos', {}, 5_000);
      if (!reply.ok) throw new Error('o motor de teste recusou');
      for (let round = 0; round < 3; round++) {
        collect();
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const chunks: Buffer[] = [];
      for await (const chunk of reply.body) chunks.push(Buffer.from(chunk as Uint8Array));
      expect(Buffer.concat(chunks).toString('utf8')).toBe(xml);
    } finally {
      server.close();
    }
  });
});
