import { fiscalCorrectionLetterSchema, fiscalJustificationSchema, fiscalSettingsSchema, fiscalToggleSchema, voidDeadline } from '@loja/shared';
import {
  auditEventData,
  FiscalActionError,
  rebuildSaleNote,
  recordEventRequest,
  refreshDocumentAndEvents,
  requestMotorEvent,
  type MotorEventKind,
} from '../fiscal/actions.ts';
import { applyNote, companyKey, dispatchEmission, fiscalIssuing, fiscalRuntime, loadFiscalConfig, motorFor, recordEmissionIntent } from '../fiscal/emission.ts';
import { currentDocument, documentView, eventInProgress, latestEmission, reissuableDocument } from '../fiscal/summary.ts';
import { getSaleDetail } from '../services/sales.ts';
import { fiscalText } from '../fiscal/payload.ts';
import { FiscalLinkError, linkFiscalCompany, webhookUrlFor, type FiscalIssuer } from '../fiscal/link.ts';
import { MotorUnreachable, type MotorNote } from '../fiscal/motor.ts';
import { audit } from '../lib/audit.ts';
import { AppError, conflict, notFound, unprocessable } from '../lib/errors.ts';
import { parse, requireUuid } from '../http/parse.ts';
import type { Ctx, Router } from '../http/router.ts';
import type { FiscalConfig } from '../generated/prisma/client.ts';
import { assertSaleVisible } from './sales.ts';

const VIEW_SALES = ['sale.create', 'sale.view_all'] as const;

function settingsView(ctx: Ctx, config: FiscalConfig | null) {
  const platform = ctx.deps.config.fiscal;
  const issuer = (config?.issuer ?? null) as FiscalIssuer | null;
  return {
    saved: Boolean(config?.cnpj),
    enabled: config?.enabled ?? false,
    environment: config?.environment ?? 'homologacao',
    cnpj: config?.cnpj ?? null,
    issuer,
    nfceSeries: config?.nfceSeries ?? 1,
    nfeSeries: config?.nfeSeries ?? null,
    pisCofinsCst: config?.pisCofinsCst ?? null,
    linked: Boolean(config?.companyId && config.apiKeyEnc && config.webhookSecretEnc),
    linkedAt: config?.linkedAt ?? null,
    pausedReason: config?.pausedReason ?? null,
    pausedAt: config?.pausedAt ?? null,
    platform: { available: Boolean(platform), productionAllowed: platform?.productionAllowed ?? false },
  };
}

async function pendingVoids(ctx: Ctx, environment: string) {
  const documents = await ctx.deps.db.fiscalDocument.findMany({
    where: { status: 'rejeitada', contingency: false, environment, events: { none: { kind: 'inutilizacao', status: 'registrado' } } },
    include: { events: true, emission: { select: { sale: { select: { id: true, number: true } } } } },
  });
  const now = ctx.deps.clock.now();
  return documents
    .map((document) => ({
      documentId: document.id,
      saleId: document.emission.sale.id,
      saleNumber: document.emission.sale.number,
      model: document.model,
      series: document.series,
      number: document.number,
      deadline: voidDeadline(document.accessKey, now),
      voiding: eventInProgress(document)?.kind === 'inutilizacao',
    }))
    .sort((a, b) => (a.deadline?.day ?? '').localeCompare(b.deadline?.day ?? '') || a.model - b.model || a.series - b.series || a.number - b.number);
}

async function fiscalSettings(ctx: Ctx) {
  const config = await loadFiscalConfig(ctx.deps.db);
  const counts = await ctx.deps.db.fiscalEmission.groupBy({ by: ['state'], _count: { _all: true } });
  return {
    ...settingsView(ctx, config),
    emissions: Object.fromEntries(counts.map((row) => [row.state, row._count._all])),
    pendingVoids: config ? await pendingVoids(ctx, config.environment) : [],
  };
}

async function saveFiscalSettings(ctx: Ctx) {
  const input = parse(fiscalSettingsSchema, ctx.body);
  const before = await loadFiscalConfig(ctx.deps.db);
  const linked = Boolean(before?.companyId);
  if (linked && before?.cnpj && before.cnpj !== input.cnpj) throw conflict('A loja já está vinculada ao emissor com outro CNPJ. A troca de CNPJ é feita no servidor.');
  if (linked && before?.environment !== input.environment) throw conflict('A troca de ambiente de uma loja vinculada é feita no servidor.');
  if (input.environment === 'producao' && !ctx.deps.config.fiscal?.productionAllowed) {
    throw unprocessable('A emissão em produção ainda não está liberada para esta loja.', 'PRODUCTION_LOCKED');
  }
  const { environment, cnpj, nfceSeries, nfeSeries, pisCofinsCst, ...issuer } = input;
  const data = { environment, cnpj, nfceSeries, nfeSeries, pisCofinsCst, issuer };
  const saved = await ctx.deps.db.$transaction(async (tx) => {
    const row = before ? await tx.fiscalConfig.update({ where: { id: before.id }, data }) : await tx.fiscalConfig.create({ data });
    await audit(tx, {
      userId: ctx.user.id,
      action: 'fiscal.settings_updated',
      entity: 'FiscalConfig',
      entityId: row.id,
      before: before ? { environment: before.environment, cnpj: before.cnpj, issuer: before.issuer, nfceSeries: before.nfceSeries, nfeSeries: before.nfeSeries, pisCofinsCst: before.pisCofinsCst } : null,
      after: data,
      ip: ctx.ip,
    });
    return row;
  });
  let syncError: string | null = null;
  const platform = ctx.deps.config.fiscal;
  if (linked && platform) {
    const runtime = fiscalRuntime(ctx.deps);
    const webhookUrl = webhookUrlFor(platform, runtime.slug);
    if (!webhookUrl) {
      syncError = 'O endereço de avisos fiscais não está configurado nesta instalação.';
    } else {
      try {
        await linkFiscalCompany({ db: ctx.deps.db, secretKey: runtime.secretKey, slug: runtime.slug, platform, webhookUrl }, runtime.now());
      } catch (error) {
        if (!(error instanceof FiscalLinkError) && !(error instanceof MotorUnreachable)) throw error;
        syncError = `Salvo na loja, mas o emissor não recebeu a alteração: ${error.message}`;
      }
    }
  }
  return { ...settingsView(ctx, await loadFiscalConfig(ctx.deps.db) ?? saved), syncError };
}

async function toggleFiscal(ctx: Ctx) {
  const { enabled } = parse(fiscalToggleSchema, ctx.body);
  const config = await loadFiscalConfig(ctx.deps.db);
  if (!config) throw unprocessable('Preencha os dados fiscais antes de ligar a emissão.', 'FISCAL_NOT_READY');
  if (enabled) {
    const platform = ctx.deps.config.fiscal;
    if (!platform) throw unprocessable('O emissor fiscal não está configurado nesta instalação.', 'FISCAL_UNAVAILABLE');
    if (!config.companyId || !config.apiKeyEnc || !config.webhookSecretEnc) throw unprocessable('A loja ainda não foi vinculada ao emissor fiscal.', 'FISCAL_NOT_LINKED');
    if (config.pausedReason) throw unprocessable(`A emissão está pausada: ${config.pausedReason}. Retome antes de ligar.`, 'FISCAL_PAUSED');
    if (!companyKey(fiscalRuntime(ctx.deps), config)) throw unprocessable('A chave do emissor não abre nesta loja. Vincule de novo no servidor.', 'FISCAL_KEY');
    if (config.environment === 'producao' && !platform.productionAllowed) throw unprocessable('A emissão em produção ainda não está liberada para esta loja.', 'PRODUCTION_LOCKED');
  }
  if (config.enabled === enabled) return settingsView(ctx, config);
  const updated = await ctx.deps.db.$transaction(async (tx) => {
    const row = await tx.fiscalConfig.update({ where: { id: config.id }, data: { enabled } });
    await audit(tx, {
      userId: ctx.user.id,
      action: enabled ? 'fiscal.enabled' : 'fiscal.disabled',
      entity: 'FiscalConfig',
      entityId: config.id,
      after: { enabled, environment: config.environment },
      ip: ctx.ip,
    });
    return row;
  });
  return settingsView(ctx, updated);
}

async function resumeFiscal(ctx: Ctx) {
  const config = await loadFiscalConfig(ctx.deps.db);
  if (!config?.pausedReason) throw conflict('A emissão não está pausada.');
  if (!companyKey(fiscalRuntime(ctx.deps), config)) throw unprocessable('A chave do emissor não abre nesta loja. Vincule de novo no servidor antes de retomar.', 'FISCAL_KEY');
  const resumed = await ctx.deps.db.$transaction(async (tx) => {
    const row = await tx.fiscalConfig.update({ where: { id: config.id }, data: { pausedReason: null, pausedAt: null } });
    const parked = await tx.fiscalEmission.updateMany({ where: { state: 'parked' }, data: { state: 'pending', error: null, nextTryAt: null, leaseUntil: null } });
    await audit(tx, {
      userId: ctx.user.id,
      action: 'fiscal.resumed',
      entity: 'FiscalConfig',
      entityId: config.id,
      before: { pausedReason: config.pausedReason },
      after: { resumedEmissions: parked.count },
      ip: ctx.ip,
    });
    return row;
  });
  return settingsView(ctx, resumed);
}

async function saleDocument(ctx: Ctx) {
  const saleId = requireUuid(ctx.params.id);
  const documentId = requireUuid(ctx.params.documentId, 'Documento');
  await assertSaleVisible(ctx, saleId);
  const document = await ctx.deps.db.fiscalDocument.findFirst({ where: { id: documentId, emission: { saleId } } });
  if (!document) throw notFound('Documento fiscal não encontrado.');
  return document;
}

function motorOrThrow(ctx: Ctx, config: FiscalConfig | null) {
  const motor = config ? motorFor(fiscalRuntime(ctx.deps), config) : null;
  if (!motor) throw new AppError(503, 'O emissor fiscal não está disponível para esta loja agora.', 'FISCAL_UNAVAILABLE');
  return motor;
}

async function documentFile(ctx: Ctx, kind: 'pdf' | 'xml') {
  const document = await saleDocument(ctx);
  const motor = motorOrThrow(ctx, await loadFiscalConfig(ctx.deps.db));
  let file;
  try {
    file = await motor.file(`/v1/notas/${encodeURIComponent(document.motorId)}/${kind}`);
  } catch (error) {
    if (error instanceof MotorUnreachable) throw new AppError(503, 'O emissor fiscal não respondeu. Tente de novo.', 'FISCAL_UNAVAILABLE');
    throw error;
  }
  if (file.status === 404 || file.status === 409) throw conflict(kind === 'pdf' ? 'Esta nota ainda não tem DANFCE para imprimir.' : 'Esta nota ainda não tem XML.');
  if (file.status !== 200) throw new AppError(503, 'O emissor fiscal não entregou o arquivo. Tente de novo.', 'FISCAL_UNAVAILABLE');
  const name = `${document.model === 65 ? 'nfce' : 'nfe'}-${document.series}-${document.number}${document.contingency ? '-contingencia' : ''}.${kind}`;
  ctx.reply.header('Content-Type', kind === 'pdf' ? 'application/pdf' : 'application/xml; charset=utf-8');
  ctx.reply.header('Content-Disposition', `${kind === 'pdf' ? 'inline' : 'attachment'}; filename="${name}"`);
  ctx.reply.header('Cache-Control', 'no-store');
  return ctx.reply.send(file.bytes);
}

async function refreshSaleFiscal(ctx: Ctx) {
  const saleId = requireUuid(ctx.params.id);
  await assertSaleVisible(ctx, saleId);
  const runtime = fiscalRuntime(ctx.deps);
  const emissions = await ctx.deps.db.fiscalEmission.findMany({ where: { saleId }, include: { documents: { select: { id: true, motorId: true } } } });
  const config = await loadFiscalConfig(ctx.deps.db);
  const motor = config && !config.pausedReason ? motorFor(runtime, config) : null;
  try {
    for (const emission of emissions) {
      if (emission.state === 'pending') {
        await ctx.deps.db.fiscalEmission.updateMany({ where: { id: emission.id, state: 'pending', leaseUntil: null }, data: { nextTryAt: null } });
        await dispatchEmission(runtime, emission.id);
      }
      if (!motor) continue;
      for (const document of emission.documents) await refreshDocumentAndEvents(runtime, motor, document);
    }
  } catch (error) {
    if (!(error instanceof MotorUnreachable)) throw error;
  }
  return { ok: true };
}

function actionError(error: unknown): never {
  if (error instanceof FiscalActionError) throw new AppError(error.status, error.message, error.code);
  if (error instanceof MotorUnreachable) throw new AppError(503, 'O emissor fiscal não respondeu. Nada foi alterado; tente de novo.', 'FISCAL_UNAVAILABLE');
  throw error;
}

async function documentForAction(ctx: Ctx) {
  const document = await saleDocument(ctx);
  const withEvents = await ctx.deps.db.fiscalDocument.findUniqueOrThrow({ where: { id: document.id }, include: { events: true, emission: { include: { sale: { select: { id: true, status: true, number: true } } } } } });
  return { document: withEvents, view: documentView(withEvents), sale: withEvents.emission.sale };
}

const EVENT_RULES: Record<MotorEventKind, { allowed: (view: ReturnType<typeof documentView>) => boolean; refusal: string; audit: 'fiscal.cancel_requested' | 'fiscal.void_requested' | 'fiscal.correction_letter_requested' }> = {
  cancelamento: { allowed: (view) => view.actions.cancel, refusal: 'Esta nota não pode ser cancelada agora.', audit: 'fiscal.cancel_requested' },
  inutilizacao: { allowed: (view) => view.actions.voidNumber, refusal: 'Só o número de uma nota normal rejeitada pode ser inutilizado.', audit: 'fiscal.void_requested' },
  carta_correcao: { allowed: (view) => view.actions.correctionLetter, refusal: 'Carta de correção só vale para NF-e autorizada.', audit: 'fiscal.correction_letter_requested' },
};

async function fiscalEventAction(ctx: Ctx, kind: MotorEventKind) {
  const raw = kind === 'carta_correcao' ? parse(fiscalCorrectionLetterSchema, ctx.body).text : parse(fiscalJustificationSchema, ctx.body).justification;
  const text = fiscalText(raw, kind === 'carta_correcao' ? 1000 : 255);
  if (text.length < 15) throw unprocessable('Escreva o motivo com pelo menos 15 caracteres simples.', 'FISCAL_TEXT');
  const { document, view, sale } = await documentForAction(ctx);
  const rule = EVENT_RULES[kind];
  if (!rule.allowed(view)) throw conflict(rule.refusal);
  const motor = motorOrThrow(ctx, await loadFiscalConfig(ctx.deps.db));
  try {
    const result = await requestMotorEvent(motor, document.motorId, kind, text);
    const now = ctx.deps.clock.now();
    const event = await ctx.deps.db.$transaction(async (tx) => {
      const row = await recordEventRequest(tx, { documentId: document.id, kind, text, requestedById: ctx.user.id, result, now });
      await audit(tx, {
        userId: ctx.user.id,
        approvedById: ctx.approver?.id ?? null,
        action: rule.audit,
        entity: 'Sale',
        entityId: sale.id,
        after: auditEventData(document, { event: row.status, reason: text, result: row.result }),
        ip: ctx.ip,
      });
      return row;
    });
    if (result.outcome === 'refused') throw new AppError(409, `O emissor recusou: ${result.message}`, 'FISCAL_EVENT_REFUSED', { eventId: event.id });
  } catch (error) {
    actionError(error);
  }
  return getSaleDetail(ctx.deps.db, sale.id);
}

async function correctContingency(ctx: Ctx) {
  const { document, view, sale } = await documentForAction(ctx);
  if (!view.actions.correct) throw conflict('Só a NFC-e de contingência rejeitada é corrigida e reenviada com o mesmo número.');
  const config = await loadFiscalConfig(ctx.deps.db);
  const motor = motorOrThrow(ctx, config);
  const { build } = await rebuildSaleNote(ctx.deps.db, config!, sale.id, 65);
  if (!build.ok) throw unprocessable(build.errors[0]!, 'FISCAL_INVALID', { errors: build.errors });
  try {
    const reply = await motor.json<MotorNote>('POST', `/v1/notas/${encodeURIComponent(document.motorId)}/correcao`, { nota: build.nota });
    if (reply.status !== 200 && reply.status !== 202) throw new FiscalActionError(`O emissor recusou a correção: ${(reply.body as { mensagem?: string }).mensagem ?? reply.status}`, 'FISCAL_CORRECTION_REFUSED');
    await applyNote(fiscalRuntime(ctx.deps), motor, document.emissionId, reply.body);
    await audit(ctx.deps.db, {
      userId: ctx.user.id,
      approvedById: ctx.approver?.id ?? null,
      action: 'fiscal.contingency_corrected',
      entity: 'Sale',
      entityId: sale.id,
      after: auditEventData(document, { status: reply.body.situacao }),
      ip: ctx.ip,
    });
  } catch (error) {
    actionError(error);
  }
  return getSaleDetail(ctx.deps.db, sale.id);
}

async function reissueSaleFiscal(ctx: Ctx) {
  const saleId = requireUuid(ctx.params.id);
  await assertSaleVisible(ctx, saleId);
  const config = await loadFiscalConfig(ctx.deps.db);
  if (!fiscalIssuing(config)) throw unprocessable('A emissão de nota está desligada nesta loja.', 'FISCAL_DISABLED');
  const detail = await getSaleDetail(ctx.deps.db, saleId);
  if (!detail.fiscal.canReissue) throw conflict('Esta venda não tem nota para emitir de novo agora.');
  const emissionId = await ctx.deps.db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Sale" WHERE id = ${saleId}::uuid FOR UPDATE`;
    const emissions = await tx.fiscalEmission.findMany({ where: { saleId }, include: { documents: true } });
    const latest = latestEmission(emissions);
    const current = currentDocument(latest);
    if (!latest || (latest.state !== 'invalid' && !(current && reissuableDocument(current)))) {
      throw conflict('A nota desta venda mudou de situação. Atualize a tela.');
    }
    const { build, model } = await rebuildSaleNote(tx, config, saleId);
    if (!build.ok) throw unprocessable(build.errors[0]!, 'FISCAL_INVALID', { errors: build.errors });
    const id = await recordEmissionIntent(tx, config, { saleId, model, nota: build.nota, createdById: ctx.user.id, at: ctx.deps.clock.now() });
    await audit(tx, {
      userId: ctx.user.id,
      approvedById: ctx.approver?.id ?? null,
      action: 'fiscal.reissued',
      entity: 'Sale',
      entityId: saleId,
      before: { attempt: latest.attempt, state: latest.state, document: current ? { number: current.number, status: current.status } : null },
      after: { attempt: latest.attempt + 1, model },
      ip: ctx.ip,
    });
    return id;
  });
  try {
    await dispatchEmission(fiscalRuntime(ctx.deps), emissionId);
  } catch (error) {
    ctx.req.log.error({ err: error, emissionId }, 'reenvio fiscal falhou; a varredura tenta de novo');
  }
  return getSaleDetail(ctx.deps.db, saleId);
}

export function fiscalRoutes(r: Router) {
  r.get('/api/fiscal/settings', 'settings.manage', fiscalSettings);
  r.put('/api/fiscal/settings', 'settings.manage', saveFiscalSettings);
  r.put('/api/fiscal/enabled', 'settings.manage', toggleFiscal);
  r.post('/api/fiscal/resume', 'settings.manage', resumeFiscal);
  r.get('/api/sales/:id/fiscal/:documentId/pdf', [...VIEW_SALES], (ctx) => documentFile(ctx, 'pdf'));
  r.get('/api/sales/:id/fiscal/:documentId/xml', [...VIEW_SALES], (ctx) => documentFile(ctx, 'xml'));
  r.post('/api/sales/:id/fiscal/refresh', [...VIEW_SALES], refreshSaleFiscal);
  r.post('/api/sales/:id/fiscal/reissue', 'fiscal.manage', reissueSaleFiscal, { approvable: true });
  r.post('/api/sales/:id/fiscal/:documentId/cancel', 'fiscal.manage', (ctx) => fiscalEventAction(ctx, 'cancelamento'), { approvable: true });
  r.post('/api/sales/:id/fiscal/:documentId/void', 'fiscal.manage', (ctx) => fiscalEventAction(ctx, 'inutilizacao'), { approvable: true });
  r.post('/api/sales/:id/fiscal/:documentId/correction-letter', 'fiscal.manage', (ctx) => fiscalEventAction(ctx, 'carta_correcao'), { approvable: true });
  r.post('/api/sales/:id/fiscal/:documentId/correct', 'fiscal.manage', correctContingency, { approvable: true });
}
