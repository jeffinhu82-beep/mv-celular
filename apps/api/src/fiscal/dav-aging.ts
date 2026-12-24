import { DAV_HOLD_LABELS, DAV_OVERDUE_DAYS, davAgeDays, davOverdue, davReference, type DavHoldCode } from '@loja/shared';
import type { Tx } from '../db.ts';
import type { FiscalConfig } from '../generated/prisma/client.ts';
import { audit } from '../lib/audit.ts';
import { DAV_PAID_HOLD_REASON, holdDav } from '../services/dav.ts';
import { rebuildSaleNote } from './actions.ts';
import { dispatchEmission, fiscalIssuing, loadFiscalConfig, motorFor, recordEmissionIntent, type FiscalRuntime } from './emission.ts';
import { MotorUnreachable, type MotorClient } from './motor.ts';

const DAY_MS = 86_400_000;
const ACTIVE_EMISSION_STATES = ['pending', 'parked', 'accepted'];
const FAILED_EMISSION_STATES = ['invalid', 'withdrawn'];
const FAILED_DOCUMENT_STATUSES = ['rejeitada'];
const DEFAULT_LIMIT = 50;

export const DAV_HOLD_REASONS: Record<Exclude<DavHoldCode, 'paid_operation' | 'fiscal_data'>, string> = {
  device_in_store:
    'A OS não foi entregue e não gerou venda. Emitir NFC-e do aparelho parado na loja ou da mão de obra seria supor uma venda de mercadoria que não houve. Fica em aberto até a SEF/SC ou o contador decidir (Pergunta 19).',
  service_items:
    'O DAV tem serviço ou mão de obra. A NFC-e é só de mercadoria e a parte de serviço vai em NFS-e, que ainda não está ligada. Separar a operação depende do contador (Perguntas 2 e 20).',
  pending_balance:
    'A venda tem saldo a receber. Como registrar o valor em aberto na NFC-e depende do contador (Pergunta 7); a emissão automática não decide isso.',
};

export type DavAgingGate = { ok: true; config: FiscalConfig; motor: MotorClient } | { ok: false; code: string; reason: string };

export async function davAgingGate(runtime: FiscalRuntime): Promise<DavAgingGate> {
  if (!runtime.platform?.davAutoEmission) {
    return { ok: false, code: 'DAV_AUTO_DISABLED', reason: 'A NFC-e automática dos DAV está desligada nesta instalação. Ela só roda contra o simulador (FISCAL_DAV_AUTO_EMISSION=simulador).' };
  }
  const config = await loadFiscalConfig(runtime.db);
  if (!config || !fiscalIssuing(config)) return { ok: false, code: 'DAV_AUTO_NOT_ISSUING', reason: 'A loja não está emitindo nota.' };
  if (config.environment !== 'homologacao') {
    return { ok: false, code: 'DAV_AUTO_OFFICIAL', reason: 'A NFC-e automática dos DAV só roda em homologação contra o simulador. Em produção ela fica bloqueada até a validação da SEF/SC.' };
  }
  if (config.pausedReason) return { ok: false, code: 'DAV_AUTO_PAUSED', reason: `A emissão está pausada: ${config.pausedReason}` };
  const motor = motorFor(runtime, config);
  if (!motor) return { ok: false, code: 'DAV_AUTO_NOT_ISSUING', reason: 'A loja não está vinculada ao emissor fiscal.' };
  try {
    const reply = await motor.json<{ alvo?: string }>('GET', '/v1/ambiente');
    if (reply.status === 200 && reply.body.alvo === 'simulador') return { ok: true, config, motor };
    const alvo = reply.status === 200 ? reply.body.alvo : null;
    return {
      ok: false,
      code: 'DAV_AUTO_OFFICIAL',
      reason: alvo ? `O emissor está apontado para ${alvo}. A NFC-e automática dos DAV só roda contra o simulador.` : 'O emissor não confirmou que está no simulador. A NFC-e automática dos DAV fica bloqueada.',
    };
  } catch (error) {
    if (!(error instanceof MotorUnreachable)) throw error;
    return { ok: false, code: 'DAV_AUTO_UNREACHABLE', reason: 'Sem resposta do emissor para confirmar o simulador. A NFC-e automática dos DAV fica bloqueada.' };
  }
}

export interface DavAgingResult {
  emitted: string[];
  reconciled: string[];
  reopened: string[];
  held: { number: string; code: DavHoldCode }[];
  unchanged: string[];
  failed: { number: string; error: string }[];
}

type Step =
  | { kind: 'emitted'; emissionId: string }
  | { kind: 'reconciled' }
  | { kind: 'held'; code: DavHoldCode; changed: boolean }
  | { kind: 'unchanged' }
  | { kind: 'failed'; error: string };

interface RunInput {
  userId: string | null;
  ip?: string | null;
  limit?: number;
}

function overdueCutoff(now: Date): Date {
  return new Date(now.getTime() - DAV_OVERDUE_DAYS * DAY_MS);
}

async function lockDav(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM "Dav" WHERE id = ${id}::uuid FOR UPDATE`;
  return tx.dav.findUnique({ where: { id }, select: { id: true, number: true, status: true, issuedAt: true, saleId: true, serviceOrderId: true, holdCode: true, autoEmittedAt: true } });
}

async function hold(tx: Tx, dav: { id: string; number: string }, code: DavHoldCode, reason: string, input: RunInput, now: Date): Promise<Step> {
  const changed = await holdDav(tx, dav.id, code, reason, now);
  if (changed) {
    await audit(tx, { userId: input.userId, action: 'dav.auto_held', entity: 'Dav', entityId: dav.id, after: { number: dav.number, holdCode: code, holdReason: reason }, ip: input.ip ?? null });
  }
  return { kind: 'held', code, changed };
}

async function processDav(tx: Tx, runtime: FiscalRuntime, config: FiscalConfig, davId: string, input: RunInput, now: Date): Promise<Step> {
  const head = await tx.dav.findUnique({ where: { id: davId }, select: { saleId: true } });
  if (head?.saleId) await tx.$queryRaw`SELECT id FROM "Sale" WHERE id = ${head.saleId}::uuid FOR UPDATE`;
  const dav = await lockDav(tx, davId);
  if (!dav || dav.status !== 'open' || !davOverdue(davAgeDays(dav.issuedAt, now))) return { kind: 'unchanged' };
  if (dav.holdCode === 'paid_operation') return { kind: 'unchanged' };
  if (dav.holdCode === 'fiscal_data' && dav.autoEmittedAt && !input.userId) return { kind: 'held', code: 'fiscal_data', changed: false };
  if (!dav.saleId) {
    if (dav.serviceOrderId) return hold(tx, dav, 'device_in_store', DAV_HOLD_REASONS.device_in_store, input, now);
    return { kind: 'failed', error: 'DAV sem venda e sem OS.' };
  }
  const sale = await tx.sale.findUnique({
    where: { id: dav.saleId },
    select: { id: true, status: true, serviceOrderId: true, items: { select: { kind: true, productId: true, product: { select: { type: true } } } }, fiscalEmissions: { select: { state: true } } },
  });
  if (!sale) return { kind: 'failed', error: 'Venda do DAV não encontrada.' };
  if (sale.fiscalEmissions.some((emission) => ACTIVE_EMISSION_STATES.includes(emission.state))) {
    await tx.dav.update({ where: { id: dav.id }, data: { status: 'invoiced', invoicedAt: now, holdCode: null, holdReason: null, heldAt: null } });
    await audit(tx, { userId: input.userId, action: 'dav.auto_emitted', entity: 'Dav', entityId: dav.id, after: { number: dav.number, reconciled: true }, ip: input.ip ?? null });
    return { kind: 'reconciled' };
  }
  if (sale.status === 'cancelled') return { kind: 'failed', error: 'A venda foi cancelada com o DAV em aberto.' };
  const paid = sale.status !== 'quote' && (await tx.payment.count({ where: { OR: [{ saleId: sale.id }, ...(sale.serviceOrderId ? [{ serviceOrderId: sale.serviceOrderId }] : [])] } })) > 0;
  const servicePart = sale.items.some((item) => item.kind === 'service' || item.kind === 'labor' || (item.product && item.product.type !== 'product'));
  if (servicePart) return hold(tx, dav, 'service_items', DAV_HOLD_REASONS.service_items, input, now);
  if (sale.status === 'pending') return hold(tx, dav, 'pending_balance', DAV_HOLD_REASONS.pending_balance, input, now);
  const quote = sale.status === 'quote';
  const { build } = await rebuildSaleNote(tx, config, sale.id, 65, {
    noPayment: quote,
    complement: `NFC-e emitida pelo sistema: ${davReference(dav.number)} em aberto há mais de ${DAV_OVERDUE_DAYS} dias`,
  });
  if (!build.ok) return hold(tx, dav, 'fiscal_data', build.errors.join(' '), input, now);
  const emissionId = await recordEmissionIntent(tx, config, { saleId: sale.id, model: 65, nota: build.nota, createdById: input.userId, at: now });
  await tx.dav.update({ where: { id: dav.id }, data: { autoEmittedAt: now, holdCode: null, holdReason: null, heldAt: null } });
  await audit(tx, {
    userId: input.userId,
    action: 'dav.auto_emitted',
    entity: 'Dav',
    entityId: dav.id,
    after: { number: dav.number, ageDays: davAgeDays(dav.issuedAt, now), emissionId, semPagamento: quote, paid },
    ip: input.ip ?? null,
  });
  return { kind: 'emitted', emissionId };
}

async function reopenFailed(runtime: FiscalRuntime, input: RunInput, now: Date): Promise<{ id: string; number: string }[]> {
  const candidates = await runtime.db.dav.findMany({
    where: {
      status: 'invoiced',
      autoEmittedAt: { not: null },
      sale: {
        fiscalEmissions: {
          some: { OR: [{ state: { in: FAILED_EMISSION_STATES } }, { documents: { some: { status: { in: FAILED_DOCUMENT_STATUSES } } } }] },
          none: { OR: [{ state: { in: ['pending', 'parked'] } }, { state: 'accepted', documents: { some: { status: { notIn: FAILED_DOCUMENT_STATUSES } } } }] },
        },
      },
    },
    select: { id: true },
  });
  const reopened: { id: string; number: string }[] = [];
  for (const candidate of candidates) {
    const number = await runtime.db.$transaction(async (tx) => {
      const dav = await lockDav(tx, candidate.id);
      if (!dav || dav.status !== 'invoiced' || !dav.autoEmittedAt || !dav.saleId) return null;
      const emissions = await tx.fiscalEmission.findMany({
        where: { saleId: dav.saleId },
        orderBy: { attempt: 'desc' },
        select: { state: true, error: true, documents: { orderBy: { createdAt: 'desc' }, select: { status: true, reason: true } } },
      });
      const alive = emissions.some(
        (emission) =>
          ['pending', 'parked'].includes(emission.state) ||
          (emission.state === 'accepted' && (emission.documents.length === 0 || emission.documents.some((document) => !FAILED_DOCUMENT_STATUSES.includes(document.status)))),
      );
      if (alive || emissions.length === 0) return null;
      const last = emissions[0]!;
      const reason = `A NFC-e automática não foi autorizada: ${last.documents[0]?.reason ?? last.error ?? 'sem detalhe do emissor'}`;
      await tx.dav.update({ where: { id: dav.id }, data: { status: 'open', invoicedAt: null, holdCode: 'fiscal_data', holdReason: reason, heldAt: now } });
      await audit(tx, { userId: input.userId, action: 'dav.auto_held', entity: 'Dav', entityId: dav.id, after: { number: dav.number, holdCode: 'fiscal_data', holdReason: reason, reopened: true }, ip: input.ip ?? null });
      return dav.number;
    });
    if (number) reopened.push({ id: candidate.id, number });
  }
  return reopened;
}

export async function runDavAging(runtime: FiscalRuntime, gate: Extract<DavAgingGate, { ok: true }>, input: RunInput): Promise<DavAgingResult> {
  const now = runtime.now();
  const reopened = await reopenFailed(runtime, input, now);
  const result: DavAgingResult = { emitted: [], reconciled: [], reopened: reopened.map((dav) => dav.number), held: [], unchanged: [], failed: [] };
  const due = await runtime.db.dav.findMany({
    where: { status: 'open', issuedAt: { lt: overdueCutoff(now) }, id: { notIn: reopened.map((dav) => dav.id) } },
    orderBy: { number: 'asc' },
    take: input.limit ?? DEFAULT_LIMIT,
    select: { id: true, number: true },
  });
  const dispatch: string[] = [];
  for (const dav of due) {
    try {
      const step = await runtime.db.$transaction((tx) => processDav(tx, runtime, gate.config, dav.id, input, now));
      if (step.kind === 'emitted') {
        result.emitted.push(dav.number);
        dispatch.push(step.emissionId);
      } else if (step.kind === 'reconciled') result.reconciled.push(dav.number);
      else if (step.kind === 'held') result.held.push({ number: dav.number, code: step.code });
      else if (step.kind === 'failed') result.failed.push({ number: dav.number, error: step.error });
      else result.unchanged.push(dav.number);
    } catch (error) {
      result.failed.push({ number: dav.number, error: error instanceof Error ? error.message : String(error) });
    }
  }
  for (const emissionId of dispatch) {
    try {
      await dispatchEmission(runtime, emissionId);
    } catch (error) {
      if (!(error instanceof MotorUnreachable)) throw error;
    }
  }
  return result;
}

export function davAgingChanged(result: DavAgingResult): boolean {
  return result.emitted.length + result.reconciled.length + result.reopened.length + result.failed.length > 0;
}

export function holdLabel(code: string | null): string | null {
  return code && code in DAV_HOLD_LABELS ? DAV_HOLD_LABELS[code as DavHoldCode] : null;
}

export { DAV_PAID_HOLD_REASON };
