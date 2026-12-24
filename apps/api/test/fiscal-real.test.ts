import { spawn } from 'node:child_process';
import { createHash, randomUUID, verify, X509Certificate } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { loadConfig, type FiscalPlatformConfig } from '../src/config.ts';
import { companyKey, fiscalRuntime, loadFiscalConfig, sweepFiscal } from '../src/fiscal/emission.ts';
import { systemClock } from '../src/lib/clock.ts';
import { seedBase } from '../src/seed/base.ts';
import { dayKey, voidDeadlineDay } from '@loja/shared';
import { PASSWORD, resetDatabase, TEST_PAF, testDb } from './helpers.ts';

const API_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOTOR_URL = process.env.FISCAL_REAL_MOTOR_URL?.replace(/\/+$/, '') ?? '';
const ADMIN_TOKEN = process.env.FISCAL_REAL_ADMIN_TOKEN ?? '';
const SIMULATOR_URL = process.env.FISCAL_REAL_SIMULATOR_URL?.replace(/\/+$/, '') ?? '';
const CERT_DIR = process.env.FISCAL_REAL_CERT_DIR ?? '';
const CERT_PASSWORD = process.env.FISCAL_REAL_CERT_PASSWORD ?? '';
const DOMAIN = process.env.FISCAL_REAL_WEBHOOK_DOMAIN ?? 'erp.localtest';
const HOOK_HOST = process.env.FISCAL_REAL_WEBHOOK_HOST ?? `loja-a.${DOMAIN}`;
const EVIDENCE_FILE = process.env.FISCAL_REAL_EVIDENCE ?? '';

const STORE = { name: 'Loja Ensaio', cnpj: '11222333000181' } as const;
const BUYER_CNPJ = '99887766000105';
const ORIGINAL_RESOLUTION_WAIT_MS = 6 * 60_000;
const WAIT_MS = 90_000;

interface Delivery {
  type: string;
  headers: Record<string, string>;
  body: string;
  status: number;
}

let platform: FiscalPlatformConfig;
let integratorToken = '';
let built: Awaited<ReturnType<typeof buildApp>>;
let appPort = 0;
let hookProxy: http.Server;
let hookPort = 0;
let motorProxy: http.Server;
let motorMode: 'pass' | 'drop_next_note' | 'unavailable' = 'pass';
let cookie = '';
let productId = '';
const notePosts = new Map<string, number>();
const deliveries: Delivery[] = [];
const contingencySales: Record<'outage' | 'lostAnswer', string> = { outage: '', lostAnswer: '' };
const evidence: unknown[] = [];
const db = testDb();

const record = (step: string, data: Record<string, unknown>) => evidence.push({ step, ...data });

function call(method: string, url: string, options: { body?: unknown; headers?: Record<string, string>; raw?: string } = {}) {
  return built.app.inject({
    method: method as 'GET',
    url,
    headers: { ...(cookie ? { cookie } : {}), ...options.headers },
    ...(options.raw !== undefined ? { payload: options.raw } : options.body === undefined ? {} : { payload: options.body as object }),
  });
}

async function motorAdmin(method: string, url: string, body?: unknown) {
  const response = await fetch(`${MOTOR_URL}${url}`, {
    method,
    headers: { authorization: `Bearer ${ADMIN_TOKEN}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json().catch(() => null)) as any };
}

async function simulator(cnpj: string, cenario: string) {
  const response = await fetch(`${SIMULATOR_URL}/cenarios`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cnpj, cenario }) });
  expect(response.status).toBeLessThan(300);
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

function closeServer(server: http.Server | undefined): Promise<void> {
  return new Promise((resolve) => (server ? server.close(() => resolve()) : resolve()));
}

function readBody(request: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

function forward(port: number, request: http.IncomingMessage, body: Buffer, hostHeader?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const headers = { ...request.headers, ...(hostHeader ? { host: hostHeader } : {}) };
    const outgoing = http.request({ host: '127.0.0.1', port, method: request.method, path: request.url, headers }, (answer) => {
      const chunks: Buffer[] = [];
      answer.on('data', (chunk: Buffer) => chunks.push(chunk));
      answer.on('end', () => resolve({ status: answer.statusCode ?? 0, headers: answer.headers, body: Buffer.concat(chunks) }));
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

function startHookProxy(): http.Server {
  return http.createServer(async (request, response) => {
    const body = await readBody(request);
    try {
      const answer = await forward(appPort, request, body);
      const pick = (name: string) => String(request.headers[name] ?? '');
      let type = '';
      try {
        type = JSON.parse(body.toString('utf8')).type;
      } catch {}
      deliveries.push({
        type,
        headers: { 'content-type': pick('content-type'), 'webhook-id': pick('webhook-id'), 'webhook-timestamp': pick('webhook-timestamp'), 'webhook-signature': pick('webhook-signature') },
        body: body.toString('utf8'),
        status: answer.status,
      });
      response.writeHead(answer.status, { 'content-type': String(answer.headers['content-type'] ?? 'application/json') });
      response.end(answer.body);
    } catch {
      response.writeHead(502);
      response.end();
    }
  });
}

function startMotorProxy(): http.Server {
  const target = new URL(MOTOR_URL);
  const targetPort = Number(target.port || 80);
  return http.createServer(async (request, response) => {
    const body = await readBody(request);
    const notePost = request.method === 'POST' && request.url === '/v1/notas';
    if (notePost) {
      try {
        const id = String(JSON.parse(body.toString('utf8')).idIntegracao);
        notePosts.set(id, (notePosts.get(id) ?? 0) + 1);
      } catch {}
    }
    if (motorMode === 'unavailable') {
      response.writeHead(503, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ erro: 'indisponivel' }));
      return;
    }
    try {
      const answer = await forward(targetPort, request, body, target.host);
      if (notePost && motorMode === 'drop_next_note') {
        motorMode = 'pass';
        request.socket.destroy();
        return;
      }
      response.writeHead(answer.status, answer.headers);
      response.end(answer.body);
    } catch {
      response.writeHead(502);
      response.end();
    }
  });
}

function runCli(args: string[], extraEnv: Record<string, string> = {}, input?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(path.join(API_DIR, 'node_modules', '.bin', 'tsx'), ['scripts/fiscal.ts', ...args], {
      cwd: API_DIR,
      env: {
        ...process.env,
        DATABASE_URL: process.env.TEST_DATABASE_URL!,
        FISCAL_MOTOR_URL: MOTOR_URL,
        FISCAL_INTEGRATOR_TOKEN: integratorToken,
        FISCAL_WEBHOOK_URL: platform.webhookUrlTemplate!,
        FISCAL_PRODUCTION_ALLOWED: 'false',
        FISCAL_CERT_PASSWORD: '',
        FISCAL_CSC_TOKEN: '',
        ...extraEnv,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  });
}

async function startApp() {
  const config = loadConfig({ databaseUrl: process.env.TEST_DATABASE_URL!, logger: false, loginRateLimitPerMinute: 10000, fiscal: platform });
  built = await buildApp({ config, db, clock: systemClock });
  await built.app.listen({ port: appPort, host: '127.0.0.1' });
  appPort = (built.app.server.address() as AddressInfo).port;
}

async function sale(options: { requestId?: string; qty?: number; cashCents?: number; consumerCpf?: string; extra?: Record<string, unknown> } = {}) {
  const qty = options.qty ?? 1;
  return call('POST', '/api/sales', {
    body: {
      requestId: options.requestId ?? randomUUID(),
      items: [{ productId, name: 'Capinha ensaio', qty, unitPriceCents: 3000 }],
      payments: [{ method: 'cash', amountCents: options.cashCents ?? 3000 * qty }],
      ...(options.consumerCpf ? { consumerCpf: options.consumerCpf } : {}),
      ...options.extra,
    },
  });
}

async function authorizedSale(options: Parameters<typeof sale>[0] = {}) {
  const response = await sale(options);
  expect(response.statusCode, response.body).toBe(200);
  const created = response.json() as { id: string; number: string };
  const fiscal = await waitFor(() => saleFiscal(created.id), (value) => value.situation === 'authorized', `autorização da venda ${created.number}`);
  return { id: created.id, number: created.number, fiscal };
}

function delivered(type: string) {
  return deliveries.filter((delivery) => delivery.type === type);
}

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, label: string, timeoutMs = WAIT_MS): Promise<T> {
  const started = Date.now();
  let last: T = await read();
  while (!done(last)) {
    if (Date.now() - started > timeoutMs) throw new Error(`tempo esgotado esperando ${label}: ${JSON.stringify(last)}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    last = await read();
  }
  return last;
}

function checkMenuSignature(xml: string) {
  const signedInfo = /<SignedInfo>[\s\S]*<\/SignedInfo>/.exec(xml)![0];
  const canonicalInfo = signedInfo
    .replace('<SignedInfo>', '<SignedInfo xmlns="http://www.w3.org/2000/09/xmldsig#">')
    .replace(/<(\w+)([^<>]*?)\s*\/>/g, '<$1$2></$1>');
  const base64Of = (tag: string) => Buffer.from(new RegExp(`<${tag}>([^<]+)</${tag}>`).exec(xml)![1]!.replace(/\s/g, ''), 'base64');
  const certificate = new X509Certificate(base64Of('X509Certificate'));
  const file = /<arquivo ([^>]*)><!\[CDATA\[([^\]]*)\]\]><\/arquivo>/.exec(xml)!;
  const attributes = [...file[1]!.matchAll(/(\w+)="([^"]*)"/g)].map((match) => `${match[1]}="${match[2]}"`).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const canonicalFile = `<menuFiscal xmlns="http://www.sef.sc.gov.br/nfce"><arquivo ${attributes.join(' ')}>${file[2]}</arquivo></menuFiscal>`;
  return {
    digest: createHash('sha256').update(canonicalFile).digest().equals(base64Of('DigestValue')),
    signature: verify('sha256', Buffer.from(canonicalInfo), certificate.publicKey, base64Of('SignatureValue')),
    subject: certificate.subject,
    records: Buffer.from(file[2]!, 'base64').toString('latin1').split('\r\n').filter(Boolean),
  };
}

async function saleFiscal(id: string) {
  return (await call('GET', `/api/sales/${id}`)).json().fiscal;
}

async function motorNoteByIntegration(idIntegracao: string) {
  const runtime = fiscalRuntime(built.deps);
  const config = await loadFiscalConfig(db);
  const key = companyKey(runtime, config!)!;
  const response = await fetch(`${MOTOR_URL}/v1/notas?idIntegracao=${idIntegracao}`, { headers: { authorization: `Bearer ${key}` } });
  return { status: response.status, body: (await response.json().catch(() => null)) as any };
}

async function forceDue(saleId: string) {
  await db.fiscalEmission.updateMany({ where: { saleId }, data: { nextTryAt: new Date(0), leaseUntil: null } });
}

describe.skipIf(!MOTOR_URL)('ERP → API → motor fiscal → simulador da SEFAZ, loja única', () => {
  beforeAll(async () => {
    const existing = await motorAdmin('GET', '/v1/admin/empresas');
    expect(existing.status).toBe(200);
    const taken = (existing.body.empresas as { cnpj: string }[]).some((company) => company.cnpj === STORE.cnpj);
    if (taken) throw new Error('O motor já tem a empresa sintética deste ensaio. Suba uma pilha de ensaio nova (outro -p) e aponte FISCAL_REAL_MOTOR_URL para ela.');
    const integrator = await motorAdmin('POST', '/v1/admin/integradores', { nome: `ERP ensaio ${new Date().toISOString()}` });
    expect(integrator.status).toBe(201);
    integratorToken = integrator.body.token;
    expect((await motorAdmin('PUT', `/v1/admin/integradores/${integrator.body.integrador.id}/dominio-webhook`, { dominio: DOMAIN })).status).toBe(200);

    hookProxy = startHookProxy();
    hookPort = await listen(hookProxy);
    motorProxy = startMotorProxy();
    const motorProxyPort = await listen(motorProxy);
    platform = {
      motorUrl: `http://127.0.0.1:${motorProxyPort}`,
      integratorToken,
      webhookUrlTemplate: `http://${HOOK_HOST}:${hookPort}/api/fiscal/webhook`,
      productionAllowed: false,
      timeoutMs: 20_000,
      paf: TEST_PAF,
      davAutoEmission: false,
    };

    await resetDatabase(db);
    await seedBase(db, { password: PASSWORD });
    await startApp();
    const login = await call('POST', '/api/auth/login', { body: { login: 'admin', password: PASSWORD } });
    expect(login.statusCode, login.body).toBe(200);
    cookie = String(login.headers['set-cookie']).split(';')[0]!;
  }, 180_000);

  afterAll(async () => {
    if (EVIDENCE_FILE) await writeFile(EVIDENCE_FILE, `${JSON.stringify({ geradoEm: new Date().toISOString(), motor: MOTOR_URL, loja: STORE.cnpj, passos: evidence }, null, 2)}\n`);
    await built?.app.close();
    await closeServer(hookProxy);
    await closeServer(motorProxy);
    await resetDatabase(db);
  });

  it('a loja é vinculada pela linha de comando, com certificado e CSC sem passar pelo navegador', async () => {
    const saved = await call('PUT', '/api/fiscal/settings', {
      body: {
        environment: 'homologacao',
        cnpj: STORE.cnpj,
        razaoSocial: 'LOJA ENSAIO LTDA',
        inscricaoEstadual: '123456789',
        regime: 'simples_nacional',
        logradouro: 'Rua Ficticia',
        numero: '100',
        bairro: 'Centro',
        codigoMunicipio: '4205407',
        municipio: 'Florianopolis',
        uf: 'SC',
        cep: '88010000',
        nfceSeries: 1,
        nfeSeries: 1,
        pisCofinsCst: '49',
      },
    });
    expect(saved.statusCode, saved.body).toBe(200);

    const link = await runCli(['link']);
    expect(link.stderr).toBe('');
    expect(link.code).toBe(0);
    expect(link.stdout).toContain('empresa criada');

    const certificateFile = path.join(CERT_DIR, `emitente-${STORE.cnpj}.pfx`);
    const missingPassword = await runCli(['certificate', certificateFile]);
    expect(missingPassword.code).toBe(1);
    const certificate = await runCli(['certificate', certificateFile], { FISCAL_CERT_PASSWORD: CERT_PASSWORD });
    expect(certificate.stderr).toBe('');
    expect(certificate.code).toBe(0);
    expect(certificate.stdout).toContain('certificado de');
    expect(certificate.stdout + certificate.stderr).not.toContain(CERT_PASSWORD);

    const csc = await runCli(['csc', '1'], {}, 'csc-ficticio-loja-0001\n');
    expect(csc.code).toBe(0);

    const status = await runCli(['status']);
    expect(status.code).toBe(0);
    const view = JSON.parse(status.stdout);
    expect(view).toMatchObject({ loja: 'loja', cnpj: STORE.cnpj, ambiente: 'homologacao', vinculada: true });
    expect(view.emissor).toMatchObject({ reachable: true, environment: 'homologacao', hasCertificate: true, hasCsc: true, keyWorks: true });
    expect(view.emissor.certificateValidUntil).toBeTruthy();
    expect(status.stdout).not.toMatch(/mfk_|mfi_|whsec_/);

    const enabled = await call('PUT', '/api/fiscal/enabled', { body: { enabled: true } });
    expect(enabled.statusCode).toBe(200);
    const settings = (await call('GET', '/api/fiscal/settings')).json();
    expect(JSON.stringify(settings)).not.toMatch(/mfk_|mfi_|whsec_/);
    const config = await db.fiscalConfig.findFirstOrThrow();
    record('vinculo', { empresa: config.companyId, webhook: platform.webhookUrlTemplate, certificadoValidoAte: view.emissor.certificateValidUntil });
  }, 180_000);

  it('a loja tem produto com cadastro fiscal e caixa aberto', async () => {
    const created = await call('POST', '/api/products', {
      body: { type: 'product', name: 'Capinha ensaio', sku: 'CAP-ENSAIO', priceCents: 3000, costCents: 1000, ncm: '39269090', cfop: '5102', unit: 'UN', goodsOrigin: 0, csosn: '102', initialStock: 50 },
    });
    expect(created.statusCode, created.body).toBe(200);
    productId = created.json().id;
    const opened = await call('POST', '/api/cash/open', { body: { openingCents: 0 } });
    expect(opened.statusCode, opened.body).toBe(200);
  });

  it('venda no PDV sai autorizada pelo simulador, com aviso assinado de verdade e um único movimento comercial', async () => {
    const stockBefore = (await db.product.findUniqueOrThrow({ where: { id: productId } })).stockQty;
    const response = await sale({ qty: 2, cashCents: 10000 });
    expect(response.statusCode, response.body).toBe(200);
    const created = response.json();
    expect(created.number).toBe('V-000001');
    expect(['sending', 'authorized']).toContain(created.fiscal.situation);
    const fiscal = await waitFor(() => saleFiscal(created.id), (value) => value.situation === 'authorized', 'autorização da primeira venda');
    expect(fiscal.current).toMatchObject({ model: 65, series: 1, number: 1, status: 'autorizada', environment: 'homologacao', printable: true, hasXml: true, contingency: false });
    expect(fiscal.current.accessKey.slice(6, 20)).toBe(STORE.cnpj);
    expect(fiscal.current.protocol).toBeTruthy();

    const [hook] = await waitFor(async () => delivered('nota.autorizada'), (found) => found.length > 0, 'aviso nota.autorizada');
    expect(hook!.status).toBe(200);
    expect(await db.fiscalWebhookEvent.count()).toBeGreaterThan(0);

    expect(await db.sale.count({ where: { status: { not: 'quote' } } })).toBe(1);
    expect(await db.payment.count({ where: { saleId: created.id } })).toBe(1);
    expect(await db.fiscalEmission.count({ where: { saleId: created.id } })).toBe(1);
    expect((await db.product.findUniqueOrThrow({ where: { id: productId } })).stockQty).toBe(stockBefore - 2);

    const documentId = fiscal.current.id as string;
    const xml = await call('GET', `/api/sales/${created.id}/fiscal/${documentId}/xml`);
    expect(xml.statusCode).toBe(200);
    expect(xml.body).toContain('<cStat>100</cStat>');
    expect(xml.body).toContain(STORE.cnpj);
    expect(xml.body).toContain('<vTroco>40.00</vTroco>');
    const pdf = await call('GET', `/api/sales/${created.id}/fiscal/${documentId}/pdf`);
    expect(pdf.statusCode).toBe(200);
    expect(pdf.rawPayload.subarray(0, 4).toString()).toBe('%PDF');
    const reprint = await call('GET', `/api/sales/${created.id}/fiscal/${documentId}/pdf`);
    expect(reprint.statusCode).toBe(200);
    const emission = await db.fiscalEmission.findFirstOrThrow({ where: { saleId: created.id } });
    expect(notePosts.get(emission.id)).toBe(1);
    expect(await db.fiscalDocument.count({ where: { emissionId: emission.id } })).toBe(1);

    const authentic = delivered('nota.autorizada')[0]!;
    const replayed = await call('POST', '/api/fiscal/webhook', { headers: authentic.headers, raw: authentic.body });
    expect(replayed.statusCode).toBe(200);
    expect(replayed.json().outcome).toBe('duplicate');
    const tampered = await call('POST', '/api/fiscal/webhook', { headers: authentic.headers, raw: authentic.body.replace('"autorizada"', '"cancelada"') });
    expect(tampered.statusCode).toBe(401);
    const badSignature = await call('POST', '/api/fiscal/webhook', { headers: { ...authentic.headers, 'webhook-signature': 'v1,AAAA' }, raw: authentic.body });
    expect(badSignature.statusCode).toBe(401);
    expect((await db.fiscalDocument.findFirstOrThrow({ where: { number: 1 } })).status).toBe('autorizada');
    record('venda autorizada', { venda: created.number, chave: fiscal.current.accessKey, protocolo: fiscal.current.protocol, avisos: deliveries.map((d) => `${d.type}:${d.status}`) });
    record('aviso repetido e adulterado', { repetido: replayed.json().outcome, corpoAlterado: tampered.statusCode, assinaturaInvalida: badSignature.statusCode });
  }, 120_000);

  it('clique duplo no PDV gera uma venda, uma intenção e uma nota', async () => {
    const requestId = randomUUID();
    const [first, second] = await Promise.all([sale({ requestId }), sale({ requestId })]);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(first.json().id).toBe(second.json().id);
    expect(await db.sale.count({ where: { requestId } })).toBe(1);
    const emission = await db.fiscalEmission.findFirstOrThrow({ where: { saleId: first.json().id } });
    await waitFor(() => saleFiscal(first.json().id), (value) => value.situation === 'authorized', 'autorização do clique duplo');
    expect(await db.fiscalEmission.count({ where: { saleId: first.json().id } })).toBe(1);
    expect(notePosts.get(emission.id)).toBe(1);
    record('clique duplo', { vendas: 1, envios: notePosts.get(emission.id) });
  }, 120_000);

  it('resposta do motor perdida depois de aceitar: a reconciliação consulta antes e não reenvia', async () => {
    motorMode = 'drop_next_note';
    const response = await sale();
    expect(response.statusCode).toBe(200);
    const created = response.json();
    const emission = await db.fiscalEmission.findFirstOrThrow({ where: { saleId: created.id } });
    expect(emission.state).toBe('pending');
    expect(emission.sentAt).not.toBeNull();
    expect(notePosts.get(emission.id)).toBe(1);
    await forceDue(created.id);
    await sweepFiscal(fiscalRuntime(built.deps));
    expect((await db.fiscalEmission.findUniqueOrThrow({ where: { id: emission.id } })).state).toBe('accepted');
    expect(notePosts.get(emission.id)).toBe(1);
    await waitFor(() => saleFiscal(created.id), (value) => value.situation === 'authorized', 'autorização depois da resposta perdida');
    expect((await motorNoteByIntegration(emission.id)).status).toBe(200);
    record('resposta perdida', { enviosAoMotor: notePosts.get(emission.id), situacao: 'authorized' });
  }, 120_000);

  it('reinício do serviço com nota pendente: a nova instância envia uma vez só', async () => {
    motorMode = 'unavailable';
    const response = await sale();
    expect(response.statusCode).toBe(200);
    const created = response.json();
    expect(created.fiscal.situation).toBe('sending');
    const emission = await db.fiscalEmission.findFirstOrThrow({ where: { saleId: created.id } });
    expect(emission.state).toBe('pending');
    await built.app.close();
    motorMode = 'pass';
    await startApp();
    await forceDue(created.id);
    await sweepFiscal(fiscalRuntime(built.deps));
    await waitFor(() => saleFiscal(created.id), (value) => value.situation === 'authorized', 'autorização depois do reinício');
    expect(await db.fiscalEmission.count({ where: { saleId: created.id } })).toBe(1);
    expect((await motorNoteByIntegration(emission.id)).status).toBe(200);
    record('reinicio', { pedidosNoProxy: notePosts.get(emission.id), notasNoMotor: 1, situacao: 'authorized' });
  }, 120_000);

  it('rejeição da SEFAZ chega como situação legível, sem mexer na venda', async () => {
    await simulator(STORE.cnpj, 'rejeita');
    const response = await sale();
    expect(response.statusCode).toBe(200);
    const created = response.json();
    const fiscal = await waitFor(() => saleFiscal(created.id), (value) => value.situation === 'rejected', 'rejeição');
    expect(fiscal.message).toBeTruthy();
    expect(fiscal.current.printable).toBe(false);
    const detail = (await call('GET', `/api/sales/${created.id}`)).json();
    expect(detail.status).toBe('completed');
    record('rejeicao', { motivo: fiscal.message, codigo: fiscal.current.sefazCode });
  }, 120_000);

  it('cancelar a venda dentro do prazo cancela a NFC-e no simulador; a venda é desfeita uma vez só', async () => {
    const created = await authorizedSale();
    const cancelled = await call('POST', `/api/sales/${created.id}/cancel`, { body: { reason: 'Cliente desistiu da compra no balcao' } });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    const fiscal = await waitFor(() => saleFiscal(created.id), (value) => value.situation === 'cancelled', 'cancelamento da NFC-e');
    expect(fiscal.current.status).toBe('cancelada');
    expect(fiscal.current.events[0]).toMatchObject({ kind: 'cancelamento', status: 'registrado' });
    expect(fiscal.current.events[0].protocol).toBeTruthy();
    expect(await db.payment.count({ where: { saleId: created.id, reversedAt: { not: null } } })).toBe(1);
    expect(await db.stockMovement.count({ where: { refId: created.id } })).toBe(2);
    expect((await call('POST', `/api/sales/${created.id}/cancel`, { body: { reason: 'Cliente desistiu da compra no balcao' } })).statusCode).toBe(409);
    const xml = await call('GET', `/api/sales/${created.id}/fiscal/${fiscal.current.id}/xml`);
    expect(xml.statusCode).toBe(200);
    record('cancelamento', { venda: created.number, chave: fiscal.current.accessKey, protocolo: fiscal.current.events[0].protocol, avisos: delivered('cancelamento.registrado').map((hook) => hook.status) });
  }, 120_000);

  it('SEFAZ rejeita o cancelamento: a venda já desfeita fica com a nota divergente e o motivo à vista', async () => {
    const created = await authorizedSale();
    await simulator(STORE.cnpj, 'rejeita');
    const cancelled = await call('POST', `/api/sales/${created.id}/cancel`, { body: { reason: 'Cliente desistiu da compra no balcao' } });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    const fiscal = await waitFor(() => saleFiscal(created.id), (value) => value.situation === 'divergent', 'rejeição do cancelamento');
    expect(fiscal.current.status).toBe('autorizada');
    expect(fiscal.current.events[0]).toMatchObject({ kind: 'cancelamento', status: 'rejeitado' });
    expect(fiscal.message).toContain(fiscal.current.events[0].result);
    expect(fiscal.current.actions.cancel).toBe(true);
    record('cancelamento_rejeitado', { venda: created.number, codigo: fiscal.current.events[0].sefazCode, motivo: fiscal.current.events[0].result });
  }, 120_000);

  it('rejeição recuperável: inutiliza o número no simulador e emite de novo com outro número', async () => {
    await simulator(STORE.cnpj, 'rejeita');
    const response = await sale();
    const created = response.json() as { id: string; number: string };
    const rejected = await waitFor(() => saleFiscal(created.id), (value) => value.situation === 'rejected', 'rejeição');
    expect(rejected.current.actions.voidNumber).toBe(true);
    const today = dayKey(new Date());
    expect(rejected.current.accessKey.slice(2, 6)).toBe(`${today.slice(2, 4)}${today.slice(5, 7)}`);
    const deadline = voidDeadlineDay(rejected.current.accessKey);
    expect(rejected.current.actions.voidUntil).toBe(deadline);
    const pendingVoids = async () => ((await call('GET', '/api/fiscal/settings')).json() as { pendingVoids: { documentId: string; deadline: unknown; voiding: boolean }[] }).pendingVoids;
    expect(await pendingVoids()).toContainEqual(expect.objectContaining({ documentId: rejected.current.id, deadline: { day: deadline, state: 'open' }, voiding: false }));
    const voided = await call('POST', `/api/sales/${created.id}/fiscal/${rejected.current.id}/void`, { body: { justification: 'Numero rejeitado pela SEFAZ no ensaio' } });
    expect(voided.statusCode, voided.body).toBe(200);
    const afterVoid = await waitFor(() => saleFiscal(created.id), (value) => value.current?.status === 'inutilizada' && value.current.events[0]?.status !== 'pendente', 'inutilização');
    expect(afterVoid.current.events[0]).toMatchObject({ kind: 'inutilizacao', status: 'registrado' });
    expect((await pendingVoids()).some((row) => row.documentId === rejected.current.id)).toBe(false);
    expect(afterVoid.canReissue).toBe(true);
    const reissued = await call('POST', `/api/sales/${created.id}/fiscal/reissue`, { body: {} });
    expect(reissued.statusCode, reissued.body).toBe(200);
    const authorized = await waitFor(() => saleFiscal(created.id), (value) => value.situation === 'authorized', 'nota emitida de novo');
    expect(authorized.attempt).toBe(2);
    expect(authorized.current.number).not.toBe(rejected.current.number);
    expect(await db.payment.count({ where: { saleId: created.id } })).toBe(1);
    record('inutilizacao_e_reemissao', { venda: created.number, inutilizado: rejected.current.number, prazoDaInutilizacao: deadline, nova: authorized.current.number, chave: authorized.current.accessKey });
  }, 180_000);

  it('venda para empresa sai como NF-e (modelo 55) com destinatário, DANFE e carta de correção registrada', async () => {
    const recipient = {
      document: BUYER_CNPJ,
      name: 'EMPRESA COMPRADORA DE ENSAIO LTDA',
      stateRegistrationIndicator: 'contribuinte',
      stateRegistration: '987654321',
      finalConsumer: false,
      address: { logradouro: 'Rua Ficticia', numero: '200', bairro: 'Centro', codigoMunicipio: '4205407', municipio: 'Florianopolis', uf: 'SC', cep: '88010100' },
    };
    const created = await authorizedSale({ extra: { fiscalRecipient: recipient } });
    expect(created.fiscal.current.model).toBe(55);
    expect(created.fiscal.current.accessKey.slice(20, 22)).toBe('55');
    const pdf = await call('GET', `/api/sales/${created.id}/fiscal/${created.fiscal.current.id}/pdf`);
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
    const letter = await call('POST', `/api/sales/${created.id}/fiscal/${created.fiscal.current.id}/correction-letter`, { body: { text: 'Corrigir o complemento do endereco do destinatario para sala 2' } });
    expect(letter.statusCode, letter.body).toBe(200);
    const fiscal = await waitFor(() => saleFiscal(created.id), (value) => value.current?.events?.[0]?.status === 'registrado', 'carta de correção');
    expect(fiscal.current.events[0]).toMatchObject({ kind: 'carta_correcao', sequence: 1 });
    expect(fiscal.situation).toBe('authorized');
    record('nfe_55', { venda: created.number, chave: created.fiscal.current.accessKey, protocolo: created.fiscal.current.protocol, cartaProtocolo: fiscal.current.events[0].protocol });
  }, 180_000);

  it('DAV de balcão: o orçamento vira DAV, a venda convertida sai autorizada com #DAV no infCpl e o motor assina o Arquivo III com o DAV faturado e a alteração', async () => {
    const quoted = await call('POST', '/api/quotes', { body: { items: [{ productId, name: 'Capinha ensaio', qty: 1, unitPriceCents: 3000 }] } });
    expect(quoted.statusCode, quoted.body).toBe(200);
    const davNumber = (quoted.json() as { dav: { number: string } | null }).dav?.number ?? '';
    expect(davNumber).toMatch(/^\d{10}$/);

    const converted = await call('POST', '/api/sales', {
      body: { requestId: randomUUID(), quoteId: quoted.json().id, items: [{ productId, name: 'Capinha ensaio', qty: 2, unitPriceCents: 3000 }], payments: [{ method: 'cash', amountCents: 6000 }] },
    });
    expect(converted.statusCode, converted.body).toBe(200);
    const converting = converted.json() as { id: string; number: string; dav: { number: string; status: string } };
    expect(converting.dav).toMatchObject({ number: davNumber, status: 'invoiced' });
    const fiscal = await waitFor(() => saleFiscal(converting.id), (value) => value.situation === 'authorized', `autorização da venda do DAV ${davNumber}`);
    const xml = await call('GET', `/api/sales/${converting.id}/fiscal/${fiscal.current.id}/xml`);
    expect(xml.statusCode).toBe(200);
    expect(xml.body).toContain('<cStat>100</cStat>');
    expect(/<infCpl>([^<]*)<\/infCpl>/.exec(xml.body)?.[1]).toContain(`#DAV ${davNumber}`);

    const today = dayKey(new Date());
    const file = await call('POST', '/api/menu-fiscal/davs', { body: { from: today, to: today, status: 'all' } });
    expect(file.statusCode, file.body).toBe(200);
    expect(file.headers['content-type']).toContain('application/xml');
    const signature = checkMenuSignature(file.body);
    expect(signature).toMatchObject({ digest: true, signature: true });
    expect(signature.subject).toContain(STORE.cnpj);
    const lines = signature.records;
    const ofDav = (kind: string) => lines.filter((line) => line.startsWith(kind) && line.slice(2, 15).trim() === davNumber);
    expect(lines.slice(0, 3).map((line) => line.slice(0, 2))).toEqual(['D1', 'D2', 'D3']);
    expect(lines[0]!.slice(2, 16)).toBe(STORE.cnpj);
    expect(lines[1]!.slice(2, 16)).toBe(TEST_PAF.developer.cnpj);
    expect(ofDav('D4').map((line) => line.slice(169, 170))).toEqual(['E']);
    expect(ofDav('D5')).toHaveLength(1);
    expect(ofDav('D6').map((line) => line.slice(176, 177))).toEqual(['A']);
    expect(await db.dav.count({ where: { number: davNumber, status: 'invoiced', saleId: converting.id } })).toBe(1);
    record('dav', {
      dav: davNumber,
      venda: converting.number,
      chave: fiscal.current.accessKey,
      infCpl: /<infCpl>([^<]*)<\/infCpl>/.exec(xml.body)?.[1],
      registros: Object.fromEntries(['D1', 'D2', 'D3', 'D4', 'D5', 'D6'].map((kind) => [kind, lines.filter((line) => line.startsWith(kind)).length])),
      assinatura: { digestConfere: signature.digest, rsaSha256Confere: signature.signature, titularDoCertificado: signature.subject },
    });
  }, 180_000);

  it('DAV com mais de 180 dias: o ERP confirma o simulador no /v1/ambiente real e a NFC-e automática do orçamento sai autorizada sem pagamento', async () => {
    const quoted = await call('POST', '/api/quotes', { body: { items: [{ productId, name: 'Capinha ensaio', qty: 1, unitPriceCents: 2500 }] } });
    expect(quoted.statusCode, quoted.body).toBe(200);
    const quote = quoted.json() as { id: string; dav: { number: string } };
    await db.dav.update({ where: { number: quote.dav.number }, data: { issuedAt: new Date(Date.now() - 182 * 24 * 60 * 60 * 1000) } });

    const blocked = await call('POST', '/api/menu-fiscal/davs/aging');
    expect(blocked.statusCode, blocked.body).toBe(409);
    expect(blocked.json().error.code).toBe('DAV_AUTO_DISABLED');

    platform.davAutoEmission = true;
    try {
      const run = await call('POST', '/api/menu-fiscal/davs/aging');
      expect(run.statusCode, run.body).toBe(200);
      expect((run.json() as { result: { emitted: string[] } }).result.emitted).toContain(quote.dav.number);
      const fiscal = await waitFor(() => saleFiscal(quote.id), (value) => value?.situation === 'authorized', `NFC-e automática do DAV ${quote.dav.number}`);
      const xml = await call('GET', `/api/sales/${quote.id}/fiscal/${fiscal.current.id}/xml`);
      expect(xml.statusCode).toBe(200);
      expect(xml.body).toContain('<cStat>100</cStat>');
      expect(xml.body).toContain('<tPag>90</tPag>');
      expect(/<infCpl>([^<]*)<\/infCpl>/.exec(xml.body)?.[1]).toContain(`#DAV ${quote.dav.number}`);
      expect(await db.dav.findUniqueOrThrow({ where: { number: quote.dav.number } })).toMatchObject({ status: 'invoiced', saleId: quote.id });
      expect(await db.sale.findUniqueOrThrow({ where: { id: quote.id }, select: { status: true } })).toEqual({ status: 'quote' });

      const again = await call('POST', '/api/menu-fiscal/davs/aging');
      expect(again.statusCode, again.body).toBe(200);
      expect((again.json() as { result: { emitted: string[] } }).result.emitted).toEqual([]);
      record('davAutomatico', { dav: quote.dav.number, chave: fiscal.current.accessKey, tPag: '90' });
    } finally {
      platform.davAutoEmission = false;
    }
  }, 180_000);

  it('SEFAZ fora do ar: o motor substitui por contingência e a venda segue o documento substituto', async () => {
    await simulator(STORE.cnpj, 'fora_do_ar');
    const response = await sale();
    expect(response.statusCode).toBe(200);
    const created = response.json();
    contingencySales.outage = created.id;
    const fiscal = await waitFor(
      () => saleFiscal(created.id),
      (value) => value.current?.contingency === true && ['contingency', 'authorized'].includes(value.situation),
      'contingência',
    );
    expect(fiscal.current.printable).toBe(true);
    expect(fiscal.documents.some((document: { status: string }) => document.status === 'substituida')).toBe(true);
    const authorized = await waitFor(() => saleFiscal(created.id), (value) => value.situation === 'authorized', 'autorização da contingência');
    expect(authorized.current.contingency).toBe(true);
    const pdf = await call('GET', `/api/sales/${created.id}/fiscal/${authorized.current.id}/pdf`);
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-disposition']).toContain('contingencia');
    record('contingencia', { original: fiscal.documents.find((d: { status: string }) => d.status === 'substituida')?.number, substituta: authorized.current.number });
  }, 180_000);

  it('resposta da SEFAZ perdida: a original pode ter sido autorizada, o motor substitui e a venda segue a contingência', async () => {
    await simulator(STORE.cnpj, 'resposta_perdida');
    const response = await sale();
    expect(response.statusCode, response.body).toBe(200);
    const created = response.json();
    contingencySales.lostAnswer = created.id;
    const authorized = await waitFor(
      () => saleFiscal(created.id),
      (value) => value.situation === 'authorized' && value.current?.contingency === true,
      'contingência depois da resposta perdida',
      150_000,
    );
    const original = authorized.documents.find((document: { status: string }) => document.status === 'substituida');
    expect(original).toBeTruthy();
    record('contingencia_resposta_perdida', { venda: created.number, original: original.number, substituta: authorized.current.number });
  }, 180_000);

  it.each([
    ['outage', 'inutilizacao', 'inutilizada'],
    ['lostAnswer', 'cancelamento_substituicao', 'cancelada'],
  ] as const)('contingência (%s): o motor resolve a original sozinho (%s), o aviso chega e a venda fica intacta', async (which, kind, originalStatus) => {
    const saleId = contingencySales[which];
    expect(saleId).toBeTruthy();
    const substituted = await db.fiscalDocument.findFirstOrThrow({ where: { substitutedBy: { not: null }, emission: { saleId } } });
    const resolved = await waitFor(
      () => db.fiscalEvent.findMany({ where: { documentId: substituted.id } }),
      (events) => events.some((event) => event.kind === kind && event.status === 'registrado'),
      `resolução da original da contingência (${which})`,
      ORIGINAL_RESOLUTION_WAIT_MS,
    );
    const event = resolved.find((entry) => entry.kind === kind && entry.status === 'registrado')!;
    expect(event.protocol).toBeTruthy();
    const hooks = await waitFor(async () => delivered(`${kind}.registrado`), (list) => list.length > 0, `aviso ${kind}.registrado`);
    expect(hooks.every((hook) => hook.status === 200)).toBe(true);
    const original = await db.fiscalDocument.findUniqueOrThrow({ where: { id: substituted.id } });
    expect(original.status).toBe(originalStatus);
    const detail = (await call('GET', `/api/sales/${saleId}`)).json();
    expect(detail.status).toBe('completed');
    expect(detail.fiscal.situation).toBe('authorized');
    expect(detail.fiscal.current.contingency).toBe(true);
    expect(await db.payment.count({ where: { saleId } })).toBe(1);
    expect(await db.stockMovement.count({ where: { refId: saleId } })).toBe(1);
    record('contingencia_original_resolvida', { numero: original.number, situacao: original.status, evento: event.kind, codigo: event.sefazCode, protocolo: event.protocol, avisos: hooks.map((hook) => hook.status) });
  }, ORIGINAL_RESOLUTION_WAIT_MS + 120_000);

  it('Menu Fiscal: o motor assina o Arquivo I com os P2 e E2 do ERP e as notas da loja, e exporta o XML do dia', async () => {
    const today = dayKey(new Date());
    const view = (await call('GET', '/api/menu-fiscal')).json();
    expect(view).toMatchObject({ linked: true, program: { name: TEST_PAF.name, version: TEST_PAF.version } });
    for (let round = 0; round < 10; round += 1) {
      const pending = (await call('GET', '/api/menu-fiscal')).json().incompleteProducts.items as { id: string }[];
      if (pending.length === 0) break;
      for (const item of pending) {
        const product = (await call('GET', `/api/products/${item.id}`)).json();
        const body = { ...product, ncm: product.ncm ?? '39269090', unit: product.unit ?? 'UN', ippt: 'T', icmsCst: '00', icmsRateBps: 1700, ibsCbsCst: '000', ibsCbsClass: '000001', ibsStateRateBps: 10, ibsCityRateBps: 0 };
        const saved = await call('PUT', `/api/products/${item.id}`, { body });
        expect(saved.statusCode, saved.body).toBe(200);
      }
    }
    expect((await call('GET', '/api/menu-fiscal')).json().incompleteProducts.total).toBe(0);

    const records = await call('POST', '/api/menu-fiscal/registros', { body: { from: today, to: today, stockScope: 'total' } });
    expect(records.statusCode, records.body).toBe(200);
    expect(records.headers['content-type']).toContain('application/xml');
    const xml = records.body;
    expect(xml).toContain('<menuFiscal xmlns="http://www.sef.sc.gov.br/nfce">');
    expect(xml).toContain('arqBD="Banco de dados na nuvem" arqSist="PAF-NFC-e Nuvem"');
    const signature = checkMenuSignature(xml);
    expect(signature).toMatchObject({ digest: true, signature: true });
    expect(signature.subject).toContain(STORE.cnpj);

    const lines = signature.records;
    const count = (kind: string) => lines.filter((line) => line.startsWith(kind)).length;
    const active = await db.product.findMany({ where: { type: 'product', active: true } });
    expect(lines.find((line) => line.startsWith('U1'))!.slice(2, 16)).toBe(STORE.cnpj);
    expect(lines.find((line) => line.startsWith('U2'))!.slice(2, 16)).toBe(TEST_PAF.developer.cnpj);
    expect(lines.find((line) => line.startsWith('U3'))).toContain(TEST_PAF.name);
    expect(count('P2')).toBe(active.length);
    expect(count('E2')).toBe(active.filter((product) => product.tracksStock).length);
    const issued = await db.fiscalDocument.findMany({ where: { model: 65 }, select: { accessKey: true } });
    const keysInFile = [...lines.filter((line) => line.startsWith('J1')).map((line) => line.slice(24, 68)), ...lines.filter((line) => line.startsWith('N1')).map((line) => line.slice(25, 69))];
    expect(keysInFile.length).toBeGreaterThan(0);
    expect(keysInFile.every((key) => key.slice(6, 20) === STORE.cnpj)).toBe(true);
    expect(lines.filter((line) => line.startsWith('J1')).every((line) => issued.some((document) => document.accessKey === line.slice(24, 68)))).toBe(true);
    const tracked = await db.product.findUniqueOrThrow({ where: { id: productId } });
    const stockLine = lines.find((line) => line.startsWith('E2') && line.slice(2, 16).trim() === String(tracked.code))!;
    expect(stockLine.slice(122, 123)).toBe('+');

    const exported = await call('GET', `/api/menu-fiscal/exportacao?model=65&from=${today}&to=${today}`);
    expect(exported.statusCode, exported.body.slice(0, 200)).toBe(200);
    expect(exported.headers['content-type']).toBe('application/zip');
    const files = Number(exported.headers['x-total-arquivos']);
    expect(files).toBeGreaterThan(0);
    expect(exported.rawPayload.subarray(0, 2).toString('latin1')).toBe('PK');
    const zippedKeys = [...exported.rawPayload.toString('latin1').matchAll(/(\d{44})-(?:nfe|nfe-assinada|evento-[\w-]+)\.xml/g)].map((match) => match[1]!);
    expect(zippedKeys.length).toBeGreaterThan(0);
    expect(zippedKeys.every((key) => key.slice(6, 20) === STORE.cnpj && key.slice(20, 22) === '65')).toBe(true);
    record('menu_fiscal', {
      registros: Object.fromEntries(['U1', 'U2', 'U3', 'A2', 'P2', 'E2', 'J1', 'J2', 'N1', 'N2'].map((kind) => [kind, count(kind)])),
      assinatura: { digestConfere: signature.digest, rsaSha256Confere: signature.signature, titularDoCertificado: signature.subject },
      arquivosNoZipDoDia: files,
      chavesNoZip: new Set(zippedKeys).size,
    });
  }, 180_000);
});
