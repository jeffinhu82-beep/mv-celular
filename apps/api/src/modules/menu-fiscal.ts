import {
  addDays,
  dayKey,
  menuFiscalDavSchema,
  menuFiscalExportSchema,
  menuFiscalRecordsSchema,
  pafD1,
  pafD2,
  pafD3,
  pafD4,
  pafD5,
  pafD6,
  pafE2,
  pafP2,
  pafProductGaps,
  parseDayKey,
  startOfDay,
  zonedParts,
  type DavChangeKind,
  type DavFileFilter,
} from '@loja/shared';
import type { Prisma } from '../generated/prisma/client.ts';
import { agingDavs } from '../services/dav.ts';
import { davAgingGate, runDavAging } from '../fiscal/dav-aging.ts';
import type { PafPlatformConfig } from '../config.ts';
import { loadFiscalConfig, motorFor, fiscalRuntime } from '../fiscal/emission.ts';
import { MotorUnreachable, type MotorClient, type MotorStream } from '../fiscal/motor.ts';
import type { Db } from '../db.ts';
import { audit } from '../lib/audit.ts';
import { AppError, conflict, fieldError, unprocessable } from '../lib/errors.ts';
import { parse } from '../http/parse.ts';
import type { Ctx, Router } from '../http/router.ts';

const MENU_FILE_TIMEOUT_MS = 300_000;
const INCOMPLETE_LISTED = 50;
const MOTOR_MAX_RECORDS = 100_000;

const MOTOR_REFUSALS: Record<string, string> = {
  empresa_nao_configurada: 'O emitente da loja não está completo no emissor fiscal. Peça para quem cuida das configurações fiscais.',
  paf_nao_configurado: 'O emissor fiscal está sem a identificação do PAF-NFC-e (nome, versão e desenvolvedora).',
  certificado_indisponivel: 'O certificado digital A1 da loja não está disponível no emissor fiscal para assinar o arquivo.',
  periodo_grande_demais: 'O período tem documentos demais para um arquivo só. Escolha um período menor.',
  exportacao_grande_demais: 'O período tem notas demais para um arquivo só. Escolha um período menor.',
};

type MenuProduct = Awaited<ReturnType<typeof tableProducts>>[number];

function tableProducts(db: Db) {
  return db.product.findMany({ where: { type: 'product', active: true }, orderBy: { code: 'asc' } });
}

function incompleteProducts(products: MenuProduct[]) {
  return products.map((product) => ({ id: product.id, code: product.code, name: product.name, missing: pafProductGaps(product) })).filter((entry) => entry.missing.length > 0);
}

function pafOf(ctx: Ctx): PafPlatformConfig | null {
  return ctx.deps.config.fiscal?.paf ?? null;
}

async function menuMotor(ctx: Ctx): Promise<MotorClient> {
  const config = await loadFiscalConfig(ctx.deps.db);
  const motor = config ? motorFor(fiscalRuntime(ctx.deps), config) : null;
  if (!motor) throw conflict('A loja ainda não está ligada ao emissor fiscal. Peça para quem cuida das configurações fiscais.');
  return motor;
}

function pafOrThrow(ctx: Ctx): PafPlatformConfig {
  const paf = pafOf(ctx);
  if (!paf) throw conflict('A identificação do PAF-NFC-e (programa, versão, desenvolvedora e arquitetura) ainda não foi configurada nesta instalação.');
  return paf;
}

async function openingOfDay(db: Db, now: Date): Promise<Date> {
  const dayStart = startOfDay(now);
  const first = await db.fiscalDocument.findFirst({
    where: { createdAt: { gte: dayStart, lte: now } },
    orderBy: { createdAt: 'asc' },
    select: { createdAt: true, emission: { select: { sale: { select: { createdAt: true } } } } },
  });
  if (!first) return now;
  const saleCreatedAt = first.emission.sale.createdAt;
  return saleCreatedAt >= dayStart && saleCreatedAt < first.createdAt ? saleCreatedAt : first.createdAt;
}

function selectStock(products: MenuProduct[], query: string): MenuProduct[] {
  const byCode = /^\d+$/.test(query) ? products.filter((product) => product.code === Number(query)) : [];
  if (byCode.length > 0) return byCode;
  const needle = query.toLocaleLowerCase('pt-BR');
  return products.filter((product) => product.name.toLocaleLowerCase('pt-BR').includes(needle));
}

async function stockLines(db: Db, products: MenuProduct[], now: Date): Promise<string[]> {
  if (products.length === 0) return [];
  const opening = await openingOfDay(db, now);
  const later = await db.stockMovement.groupBy({ by: ['productId'], where: { productId: { in: products.map((product) => product.id) }, createdAt: { gte: opening } }, _sum: { qty: true } });
  const changedSince = new Map(later.map((row) => [row.productId, row._sum.qty ?? 0]));
  const requestedOn = dayKey(now);
  const stockOn = dayKey(opening);
  return products.map((product) =>
    pafE2({ code: product.code, name: product.name, unit: product.unit, quantity: product.stockQty - (changedSince.get(product.id) ?? 0), requestedOn, stockOn }),
  );
}

function refusal(reply: Extract<MotorStream, { ok: false }>): AppError {
  const known = reply.body.erro ? MOTOR_REFUSALS[reply.body.erro] : undefined;
  if (reply.status === 409 && known) return conflict(known);
  if (reply.status === 422) return unprocessable(known ?? reply.body.mensagem ?? 'O emissor fiscal recusou o pedido.', 'FISCAL_REFUSED');
  if (reply.status === 400) return fieldError('from', 'Período inválido.');
  return new AppError(503, 'O emissor fiscal não entregou o arquivo. Tente de novo.', 'FISCAL_UNAVAILABLE');
}

async function callMotor(call: () => Promise<MotorStream>): Promise<Extract<MotorStream, { ok: true }>> {
  let reply: MotorStream;
  try {
    reply = await call();
  } catch (error) {
    if (error instanceof MotorUnreachable) throw new AppError(503, 'O emissor fiscal não respondeu. Tente de novo.', 'FISCAL_UNAVAILABLE');
    throw error;
  }
  if (!reply.ok) throw refusal(reply);
  return reply;
}

function sendFile(ctx: Ctx, reply: Extract<MotorStream, { ok: true }>, contentType: string, filename: string) {
  ctx.reply.header('Content-Type', contentType);
  ctx.reply.header('Content-Disposition', `attachment; filename="${filename}"`);
  ctx.reply.header('Cache-Control', 'no-store');
  const total = reply.headers.get('x-total-arquivos');
  if (total) ctx.reply.header('X-Total-Arquivos', total);
  return ctx.reply.send(reply.body);
}

function periodName(from: string | null, to: string | null): string {
  return `${from ?? 'inicio'}-a-${to ?? 'hoje'}`;
}

const DAV_FILE_NAMES: Record<DavFileFilter, string> = { all: 'todos', open: 'em-aberto', invoiced: 'com-nota', closed: 'baixados' };

function davWhere(from: string | null, to: string | null, status: DavFileFilter): Prisma.DavWhereInput {
  return {
    ...(status === 'all' ? {} : { status }),
    ...(from || to ? { issuedAt: { ...(from ? { gte: parseDayKey(from) } : {}), ...(to ? { lt: addDays(parseDayKey(to), 1) } : {}) } } : {}),
  };
}

function timeOfDay(date: Date): string {
  const parts = zonedParts(date);
  return [parts.hour, parts.minute, parts.second].map((value) => String(value).padStart(2, '0')).join('');
}

async function davRecords(ctx: Ctx, paf: PafPlatformConfig, where: Prisma.DavWhereInput) {
  const config = await loadFiscalConfig(ctx.deps.db);
  const issuer = (config?.issuer ?? {}) as { razaoSocial?: string; inscricaoEstadual?: string };
  if (!config?.cnpj || !issuer.razaoSocial) throw conflict(MOTOR_REFUSALS.empresa_nao_configurada!);
  const davs = await ctx.deps.db.dav.findMany({
    where,
    orderBy: { number: 'asc' },
    include: { items: { orderBy: { position: 'asc' } }, changes: { orderBy: [{ at: 'asc' }, { createdAt: 'asc' }] } },
  });
  const header = [
    pafD1({ cnpj: config.cnpj, stateRegistration: issuer.inscricaoEstadual ?? null, cityRegistration: null, name: issuer.razaoSocial }),
    pafD2({ cnpj: paf.developer.cnpj, stateRegistration: paf.developer.stateRegistration, cityRegistration: paf.developer.cityRegistration, name: paf.developer.name }),
    pafD3({ name: paf.name, version: paf.version }),
  ];
  const d4 = davs.map((dav) =>
    pafD4({
      number: dav.number,
      issuedOn: dayKey(dav.issuedAt),
      title: dav.title,
      subtotalCents: dav.subtotalCents,
      discountCents: dav.discountCents,
      totalCents: dav.totalCents,
      customerName: dav.customerName,
      customerDocument: dav.customerDocument,
      status: dav.status,
    }),
  );
  const d5 = davs.flatMap((dav) => dav.items.map((item) => pafD5({ ...item, davNumber: dav.number, addedOn: dayKey(item.addedAt) })));
  const d6 = davs.flatMap((dav) =>
    dav.changes.map((change) =>
      pafD6({ ...change, davNumber: dav.number, changedOn: dayKey(change.at), changedAt: timeOfDay(change.at), kind: change.kind as DavChangeKind }),
    ),
  );
  return { registros: [...header, ...d4, ...d5, ...d6], counts: { D4: d4.length, D5: d5.length, D6: d6.length } };
}

async function davAgingView(ctx: Ctx) {
  const aging = await agingDavs(ctx.deps.db, ctx.deps.clock.now());
  return { overdueDavs: aging.overdue, davAging: { ...aging, autoEmission: Boolean(ctx.deps.config.fiscal?.davAutoEmission) } };
}

export function menuFiscalRoutes(r: Router) {
  r.get('/api/menu-fiscal', 'auth', async (ctx) => {
    const paf = pafOf(ctx);
    const config = await loadFiscalConfig(ctx.deps.db);
    const linked = Boolean(config && motorFor(fiscalRuntime(ctx.deps), config));
    const incomplete = incompleteProducts(await tableProducts(ctx.deps.db));
    return {
      linked,
      program: paf,
      incompleteProducts: { total: incomplete.length, items: incomplete.slice(0, INCOMPLETE_LISTED) },
      ...(await davAgingView(ctx)),
    };
  });

  r.post('/api/menu-fiscal/davs/aging', 'fiscal.manage', async (ctx) => {
    const runtime = fiscalRuntime(ctx.deps);
    const gate = await davAgingGate(runtime);
    if (!gate.ok) {
      await audit(ctx.deps.db, { userId: ctx.user.id, action: 'dav.aging_run', entity: 'Dav', after: { blocked: gate.code, reason: gate.reason }, ip: ctx.ip });
      throw new AppError(409, gate.reason, gate.code);
    }
    const result = await runDavAging(runtime, gate, { userId: ctx.user.id, ip: ctx.ip });
    await audit(ctx.deps.db, {
      userId: ctx.user.id,
      action: 'dav.aging_run',
      entity: 'Dav',
      after: {
        emitted: result.emitted.length,
        reconciled: result.reconciled.length,
        reopened: result.reopened.length,
        held: result.held.length,
        unchanged: result.unchanged.length,
        failed: result.failed.length,
      },
      ip: ctx.ip,
    });
    return { result, ...(await davAgingView(ctx)) };
  });

  r.post('/api/menu-fiscal/davs', 'auth', async (ctx) => {
    const input = parse(menuFiscalDavSchema, ctx.body);
    const paf = pafOrThrow(ctx);
    const motor = await menuMotor(ctx);
    const { registros, counts } = await davRecords(ctx, paf, davWhere(input.from, input.to, input.status));
    if (registros.length > MOTOR_MAX_RECORDS) throw unprocessable('O período tem DAV demais para um arquivo só. Escolha um período menor.', 'PAF_TOO_LARGE');
    const body = { arquivo: 'III', registros, arquiteturaBanco: paf.databaseArchitecture, arquiteturaSistema: paf.systemArchitecture };
    const reply = await callMotor(() => motor.stream('POST', '/v1/menu-fiscal/arquivos', body, MENU_FILE_TIMEOUT_MS));
    await audit(ctx.deps.db, {
      userId: ctx.user.id,
      action: 'fiscal.menu_fiscal_file',
      entity: 'MenuFiscal',
      after: { arquivo: 'III', de: input.from, ate: input.to, situacao: input.status, ...counts },
      ip: ctx.ip,
    });
    return sendFile(ctx, reply, 'application/xml; charset=utf-8', `controle-dos-dav-${DAV_FILE_NAMES[input.status]}-${periodName(input.from, input.to)}.xml`);
  });

  r.post('/api/menu-fiscal/registros', 'auth', async (ctx) => {
    const input = parse(menuFiscalRecordsSchema, ctx.body);
    const paf = pafOrThrow(ctx);
    const motor = await menuMotor(ctx);
    const products = await tableProducts(ctx.deps.db);
    const incomplete = incompleteProducts(products);
    if (incomplete.length > 0) {
      throw unprocessable(
        `${incomplete.length === 1 ? 'Um produto está' : `${incomplete.length} produtos estão`} sem todos os campos da tabela de mercadorias do PAF-NFC-e. Complete o cadastro antes de gerar o arquivo.`,
        'PAF_INCOMPLETE',
        { products: incomplete.slice(0, INCOMPLETE_LISTED), total: incomplete.length },
      );
    }
    const inStock = products.filter((product) => product.tracksStock);
    const scoped = input.stockScope === 'partial' ? selectStock(inStock, input.stockQuery!) : inStock;
    if (input.stockScope === 'partial' && scoped.length === 0) throw fieldError('stockQuery', 'Nenhuma mercadoria com estoque tem esse código ou descrição.');
    const body = {
      ...(input.from ? { de: input.from } : {}),
      ...(input.to ? { ate: input.to } : {}),
      arquiteturaBanco: paf.databaseArchitecture,
      arquiteturaSistema: paf.systemArchitecture,
      mercadorias: products.map(pafP2),
      estoque: await stockLines(ctx.deps.db, scoped, ctx.deps.clock.now()),
    };
    const reply = await callMotor(() => motor.stream('POST', '/v1/menu-fiscal/registros-do-paf', body, MENU_FILE_TIMEOUT_MS));
    await audit(ctx.deps.db, {
      userId: ctx.user.id,
      action: 'fiscal.menu_fiscal_file',
      entity: 'MenuFiscal',
      after: { arquivo: 'I', de: input.from, ate: input.to, estoque: input.stockScope, mercadorias: body.mercadorias.length, itensEmEstoque: body.estoque.length },
      ip: ctx.ip,
    });
    return sendFile(ctx, reply, 'application/xml; charset=utf-8', `registros-do-paf-${periodName(input.from, input.to)}.xml`);
  });

  r.get('/api/menu-fiscal/exportacao', 'auth', async (ctx) => {
    const input = parse(menuFiscalExportSchema, ctx.query);
    const motor = await menuMotor(ctx);
    const query = new URLSearchParams({ modelo: String(input.model), ...(input.from ? { de: input.from } : {}), ...(input.to ? { ate: input.to } : {}) });
    const reply = await callMotor(() => motor.stream('GET', `/v1/notas/exportacao?${query}`, undefined, MENU_FILE_TIMEOUT_MS));
    await audit(ctx.deps.db, {
      userId: ctx.user.id,
      action: 'fiscal.menu_fiscal_file',
      entity: 'MenuFiscal',
      after: { arquivo: 'XML', modelo: input.model, de: input.from, ate: input.to, arquivos: Number(reply.headers.get('x-total-arquivos') ?? 0) },
      ip: ctx.ip,
    });
    return sendFile(ctx, reply, 'application/zip', `xml-${input.model === 65 ? 'nfce' : 'nfe'}-${periodName(input.from, input.to)}.zip`);
  });
}
