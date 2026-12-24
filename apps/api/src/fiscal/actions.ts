import type { FiscalModel } from '@loja/shared';
import type { Db, Tx } from '../db.ts';
import type { FiscalConfig, FiscalDocument, FiscalEvent, Prisma } from '../generated/prisma/client.ts';
import { applyNote, loadFiscalConfig, motorFor, RECHECK_AFTER_MS, refreshDocument, SUBSTITUTED_WATCH_MS, sweepFiscal, type FiscalRuntime, type SweepResult } from './emission.ts';
import { MotorUnreachable, motorMessage, type MotorClient, type MotorNote } from './motor.ts';
import { buildFiscalNote, fiscalText, type FiscalProductSource, type MotorRecipient, type NfceBuild } from './payload.ts';
import { currentDocument, eventInProgress, latestEmission } from './summary.ts';

export interface MotorEvent {
  id: string;
  notaId: string;
  tipo: string;
  sequencia: number;
  texto: string;
  situacao: string;
  codigoSefaz: string | null;
  motivo: string | null;
  protocolo: string | null;
  registradoEm: string | null;
  atualizadoEm: string;
}

export type MotorEventKind = 'cancelamento' | 'inutilizacao' | 'carta_correcao';

const EVENT_PATHS: Record<MotorEventKind, { path: string; field: 'justificativa' | 'correcao' }> = {
  cancelamento: { path: 'cancelamento', field: 'justificativa' },
  inutilizacao: { path: 'inutilizacao', field: 'justificativa' },
  carta_correcao: { path: 'cartas-correcao', field: 'correcao' },
};

export type EventRequestResult = { outcome: 'accepted'; event: MotorEvent } | { outcome: 'refused'; code: string; message: string; event: MotorEvent | null };

export class FiscalActionError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 409,
  ) {
    super(message);
  }
}

export function eventText(text: string): string {
  return fiscalText(text, 255);
}

export async function requestMotorEvent(motor: MotorClient, motorId: string, kind: MotorEventKind, text: string): Promise<EventRequestResult> {
  const target = EVENT_PATHS[kind];
  const reply = await motor.json<MotorEvent & { erro?: string; evento?: MotorEvent }>('POST', `/v1/notas/${encodeURIComponent(motorId)}/${target.path}`, {
    [target.field]: text,
  });
  if (reply.status === 200 || reply.status === 202) return { outcome: 'accepted', event: reply.body };
  if (reply.status === 409 || reply.status === 400 || reply.status === 404) {
    return { outcome: 'refused', code: reply.body.erro ?? `http_${reply.status}`, message: motorMessage(reply.body), event: reply.body.evento ?? null };
  }
  throw new MotorUnreachable(`o emissor respondeu ${reply.status}: ${motorMessage(reply.body)}`);
}

function eventStatus(situacao: string): string {
  if (situacao === 'registrado' || situacao === 'rejeitado' || situacao === 'bloqueado') return situacao;
  return 'pendente';
}

function eventData(event: MotorEvent, checkedAt: Date) {
  return {
    status: eventStatus(event.situacao),
    sequence: event.sequencia,
    sefazCode: event.codigoSefaz,
    result: event.motivo,
    protocol: event.protocolo,
    registeredAt: event.registradoEm ? new Date(event.registradoEm) : null,
    checkedAt,
  };
}

export async function recordEventRequest(
  db: Db | Tx,
  input: { documentId: string; kind: string; text: string; requestedById: string | null; result: EventRequestResult; now: Date },
): Promise<FiscalEvent> {
  const { result } = input;
  if (result.outcome === 'accepted') {
    return db.fiscalEvent.upsert({
      where: { motorEventId: result.event.id },
      create: { documentId: input.documentId, kind: input.kind, motorEventId: result.event.id, text: input.text, requestedById: input.requestedById, ...eventData(result.event, input.now) },
      update: eventData(result.event, input.now),
    });
  }
  return db.fiscalEvent.create({
    data: { documentId: input.documentId, kind: input.kind, status: 'recusado', text: input.text, result: result.message, sefazCode: null, requestedById: input.requestedById, checkedAt: input.now },
  });
}

export async function applyMotorEvent(db: Db | Tx, event: MotorEvent, now: Date): Promise<void> {
  const known = await db.fiscalEvent.findUnique({ where: { motorEventId: event.id } });
  if (known) {
    await db.fiscalEvent.update({ where: { id: known.id }, data: eventData(event, now) });
    return;
  }
  const document = await db.fiscalDocument.findUnique({ where: { motorId: event.notaId }, select: { id: true } });
  if (!document) return;
  await db.fiscalEvent.create({ data: { documentId: document.id, kind: event.tipo, motorEventId: event.id, text: event.texto, requestedById: null, ...eventData(event, now) } });
}

export async function refreshMotorEvent(runtime: FiscalRuntime, motor: MotorClient, event: Pick<FiscalEvent, 'id' | 'motorEventId' | 'documentId'>): Promise<void> {
  if (!event.motorEventId) return;
  const document = await runtime.db.fiscalDocument.findUnique({ where: { id: event.documentId }, select: { motorId: true } });
  if (!document) return;
  const reply = await motor.json<MotorEvent>('GET', `/v1/notas/${encodeURIComponent(document.motorId)}/eventos/${encodeURIComponent(event.motorEventId)}`);
  if (reply.status !== 200) {
    await runtime.db.fiscalEvent.update({ where: { id: event.id }, data: { checkedAt: runtime.now() } });
    return;
  }
  await applyMotorEvent(runtime.db, reply.body, runtime.now());
  const note = await motor.json<MotorNote>('GET', `/v1/notas/${encodeURIComponent(document.motorId)}`);
  if (note.status === 200) {
    const emission = await runtime.db.fiscalDocument.findUnique({ where: { motorId: document.motorId }, select: { emissionId: true } });
    if (emission) await applyNote(runtime, motor, emission.emissionId, note.body);
  }
}

export async function refreshDocumentAndEvents(runtime: FiscalRuntime, motor: MotorClient, document: Pick<FiscalDocument, 'id' | 'motorId'>): Promise<void> {
  await refreshDocument(runtime, motor, document.motorId);
  const open = await runtime.db.fiscalEvent.findMany({ where: { documentId: document.id, status: { in: ['pendente', 'bloqueado'] } }, select: { id: true, motorEventId: true, documentId: true } });
  for (const event of open) await refreshMotorEvent(runtime, motor, event);
}

export type SaleCancelPlan =
  | { kind: 'none' }
  | { kind: 'withdraw'; emissionId: string }
  | { kind: 'motor_cancel'; document: FiscalDocument }
  | { kind: 'blocked'; message: string; code: string };

export async function planSaleCancel(db: Db | Tx, saleId: string): Promise<SaleCancelPlan> {
  const emissions = await db.fiscalEmission.findMany({ where: { saleId }, include: { documents: { include: { events: true } } } });
  const latest = latestEmission(emissions);
  if (!latest || latest.state === 'invalid' || latest.state === 'withdrawn') return { kind: 'none' };
  if (latest.state === 'pending' || latest.state === 'parked') {
    if (!latest.sentAt) return { kind: 'withdraw', emissionId: latest.id };
    return { kind: 'blocked', code: 'FISCAL_IN_FLIGHT', message: 'A nota desta venda foi enviada e ainda não tem resposta. Atualize a situação da nota e tente cancelar de novo.' };
  }
  const current = currentDocument(latest);
  if (!current) return { kind: 'blocked', code: 'FISCAL_IN_FLIGHT', message: 'A nota desta venda ainda não voltou do emissor. Atualize a situação e tente de novo.' };
  const busy = eventInProgress(current);
  if (busy) {
    if (busy.kind === 'cancelamento') return { kind: 'motor_cancel', document: current };
    return { kind: 'blocked', code: 'FISCAL_EVENT_IN_PROGRESS', message: 'A nota tem um pedido em andamento na SEFAZ. Espere o resultado antes de cancelar a venda.' };
  }
  if (current.status === 'autorizada') return { kind: 'motor_cancel', document: current };
  if (current.contingency && (current.status === 'enfileirada' || current.status === 'bloqueada')) return { kind: 'motor_cancel', document: current };
  if (current.status === 'enfileirada' || current.status === 'bloqueada') {
    return { kind: 'blocked', code: 'FISCAL_IN_FLIGHT', message: 'A nota ainda está a caminho da SEFAZ. Espere a resposta para cancelar a venda e a nota juntas.' };
  }
  if (['rejeitada', 'denegada', 'cancelada', 'inutilizada', 'duplicada'].includes(current.status)) return { kind: 'none' };
  return { kind: 'blocked', code: 'FISCAL_ATTENTION', message: 'A nota desta venda precisa de atenção no emissor antes de cancelar a venda.' };
}

export async function withdrawEmission(tx: Tx, emissionId: string, now: Date): Promise<boolean> {
  const withdrawn = await tx.fiscalEmission.updateMany({
    where: { id: emissionId, state: { in: ['pending', 'parked'] }, sentAt: null, OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }] },
    data: { state: 'withdrawn', error: 'Venda cancelada antes do envio da nota.', nextTryAt: null, leaseUntil: null },
  });
  return withdrawn.count === 1;
}

interface PreviousRequest {
  modelo?: number;
  nota?: { destinatario?: MotorRecipient; consumidorFinal?: boolean };
}

export interface RebuildOptions {
  noPayment?: boolean;
  complement?: string;
}

export async function rebuildSaleNote(db: Db | Tx, config: FiscalConfig, saleId: string, model?: FiscalModel, options: RebuildOptions = {}): Promise<{ build: NfceBuild; model: FiscalModel }> {
  const sale = await db.sale.findUnique({
    where: { id: saleId },
    include: { items: { orderBy: { position: 'asc' } }, payments: { where: { reversedAt: null }, orderBy: { receivedAt: 'asc' } }, fiscalEmissions: true, dav: { select: { number: true } } },
  });
  if (!sale) throw new FiscalActionError('Venda não encontrada.', 'NOT_FOUND', 404);
  const previous = latestEmission(sale.fiscalEmissions);
  const request = (previous?.request ?? {}) as PreviousRequest;
  const chosen = (model ?? (previous?.model as FiscalModel | undefined) ?? 65) as FiscalModel;
  const productIds = sale.items.map((item) => item.productId).filter((id): id is string => Boolean(id));
  const rows = await db.product.findMany({ where: { id: { in: productIds } } });
  const products = new Map<string, FiscalProductSource>(rows.map((row) => [row.id, row]));
  const itemsTotal = sale.items.reduce((sum, item) => sum + item.totalCents, 0);
  const issuer = (config.issuer ?? {}) as { uf?: string };
  const build = buildFiscalNote({
    model: chosen,
    saleNumber: sale.number ?? sale.id,
    davNumber: sale.dav?.number ?? null,
    items: sale.items,
    products,
    cartDiscountCents: itemsTotal - sale.totalCents,
    totalCents: sale.totalCents,
    remainingCents: sale.status === 'pending' ? sale.totalCents - sale.paidCents : 0,
    payments: options.noPayment ? [] : sale.payments,
    pisCofinsCst: config.pisCofinsCst ?? '',
    noPayment: options.noPayment === true,
    complement: options.complement ?? null,
    destinatario: request.nota?.destinatario ?? null,
    finalConsumer: request.nota?.consumidorFinal ?? true,
    issuerUf: issuer.uf ?? null,
  });
  return { build, model: chosen };
}

export function auditEventData(document: Pick<FiscalDocument, 'model' | 'series' | 'number' | 'accessKey'>, extra: Record<string, unknown>): Prisma.InputJsonValue {
  return { model: document.model, series: document.series, number: document.number, accessKey: document.accessKey, ...extra } as Prisma.InputJsonValue;
}

async function pullResolvedOriginals(runtime: FiscalRuntime, motor: MotorClient, limit: number): Promise<number> {
  const now = runtime.now();
  const originals = await runtime.db.fiscalDocument.findMany({
    where: {
      substitutedBy: { not: null },
      status: { in: ['cancelada', 'inutilizada'] },
      events: { none: {} },
      createdAt: { gt: new Date(now.getTime() - SUBSTITUTED_WATCH_MS) },
      checkedAt: { lt: new Date(now.getTime() - RECHECK_AFTER_MS) },
    },
    orderBy: { checkedAt: 'asc' },
    take: limit,
    select: { id: true, motorId: true },
  });
  let pulled = 0;
  for (const original of originals) {
    const reply = await motor.json<{ eventos: MotorEvent[] }>('GET', `/v1/notas/${encodeURIComponent(original.motorId)}/eventos`);
    if (reply.status === 200) {
      for (const event of reply.body.eventos) await applyMotorEvent(runtime.db, event, runtime.now());
      pulled += reply.body.eventos.length;
    }
    await runtime.db.fiscalDocument.update({ where: { id: original.id }, data: { checkedAt: runtime.now() } });
  }
  return pulled;
}

export async function sweepFiscalEvents(runtime: FiscalRuntime, limit = 20): Promise<number> {
  const now = runtime.now();
  const stale = await runtime.db.fiscalEvent.findMany({
    where: { status: { in: ['pendente', 'bloqueado'] }, motorEventId: { not: null }, checkedAt: { lt: new Date(now.getTime() - RECHECK_AFTER_MS) } },
    orderBy: { checkedAt: 'asc' },
    take: limit,
    select: { id: true, motorEventId: true, documentId: true },
  });
  const config = await loadFiscalConfig(runtime.db);
  const motor = config && !config.pausedReason ? motorFor(runtime, config) : null;
  if (!motor) return 0;
  let refreshed = 0;
  try {
    for (const event of stale) {
      await refreshMotorEvent(runtime, motor, event);
      refreshed += 1;
    }
    refreshed += await pullResolvedOriginals(runtime, motor, limit);
  } catch (error) {
    if (!(error instanceof MotorUnreachable)) throw error;
  }
  return refreshed;
}

export async function sweepStoreFiscal(runtime: FiscalRuntime): Promise<SweepResult & { events: number }> {
  const result = await sweepFiscal(runtime);
  const events = await sweepFiscalEvents(runtime);
  return { ...result, events };
}
