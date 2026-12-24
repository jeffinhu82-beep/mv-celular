import { FISCAL_OPEN_STATUSES } from '@loja/shared';
import type { FiscalPlatformConfig } from '../config.ts';
import type { Db, Tx } from '../db.ts';
import type { Deps } from '../deps.ts';
import type { FiscalConfig, FiscalEmission, Prisma } from '../generated/prisma/client.ts';
import { MotorClient, MotorUnreachable, motorMessage, type MotorNote } from './motor.ts';
import { openFiscalSecret, SINGLE_STORE_SLUG } from './secrets.ts';

export const LEASE_MS = 60_000;
export const RETRY_DELAYS_MS = [10_000, 30_000, 60_000, 120_000, 300_000, 600_000, 1_800_000];
export const BLOCKED_DELAY_MS = 900_000;
export const RECHECK_AFTER_MS = 120_000;
export const SUBSTITUTED_WATCH_MS = 48 * 3_600_000;

export interface FiscalRuntime {
  db: Db;
  secretKey: string;
  slug: string;
  platform: FiscalPlatformConfig | null;
  now: () => Date;
}

export function fiscalRuntime(deps: Deps): FiscalRuntime {
  return {
    db: deps.db,
    secretKey: deps.config.secretEncryptionKey,
    slug: SINGLE_STORE_SLUG,
    platform: deps.config.fiscal,
    now: () => deps.clock.now(),
  };
}

export async function loadFiscalConfig(db: Db | Tx): Promise<FiscalConfig | null> {
  return db.fiscalConfig.findFirst({ orderBy: { createdAt: 'asc' } });
}

export function fiscalIssuing(config: FiscalConfig | null): config is FiscalConfig & { companyId: string; apiKeyEnc: string } {
  return Boolean(config?.enabled && config.companyId && config.apiKeyEnc);
}

export function companyKey(runtime: Pick<FiscalRuntime, 'secretKey' | 'slug'>, config: FiscalConfig): string | null {
  if (!config.companyId || !config.apiKeyEnc) return null;
  return openFiscalSecret(config.apiKeyEnc, runtime.secretKey, runtime.slug, config.companyId, 'apiKey');
}

export function motorFor(runtime: FiscalRuntime, config: FiscalConfig): MotorClient | null {
  if (!runtime.platform) return null;
  const key = companyKey(runtime, config);
  return key ? new MotorClient(runtime.platform.motorUrl, key, runtime.platform.timeoutMs) : null;
}

export interface EmissionIntent {
  saleId: string;
  model: 55 | 65;
  nota: Record<string, unknown>;
  createdById: string | null;
  at: Date;
}

export async function recordEmissionIntent(tx: Tx, config: FiscalConfig, intent: EmissionIntent): Promise<string> {
  const last = await tx.fiscalEmission.findFirst({ where: { saleId: intent.saleId }, orderBy: { attempt: 'desc' }, select: { attempt: true } });
  const id = crypto.randomUUID();
  await tx.fiscalEmission.create({
    data: {
      id,
      saleId: intent.saleId,
      attempt: (last?.attempt ?? 0) + 1,
      model: intent.model,
      environment: config.environment,
      request: { idIntegracao: id, modelo: intent.model, nota: intent.nota } as Prisma.InputJsonValue,
      state: config.pausedReason ? 'parked' : 'pending',
      error: config.pausedReason ? `Emissão pausada: ${config.pausedReason}` : null,
      createdById: intent.createdById,
    },
  });
  await tx.dav.updateMany({ where: { saleId: intent.saleId, status: 'open' }, data: { status: 'invoiced', invoicedAt: intent.at } });
  return id;
}

function retryDelay(tries: number): number {
  return RETRY_DELAYS_MS[Math.min(Math.max(tries - 1, 0), RETRY_DELAYS_MS.length - 1)]!;
}

async function claim(runtime: FiscalRuntime, id: string): Promise<FiscalEmission | null> {
  const now = runtime.now();
  const claimed = await runtime.db.fiscalEmission.updateMany({
    where: {
      id,
      state: 'pending',
      OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
      AND: [{ OR: [{ nextTryAt: null }, { nextTryAt: { lte: now } }] }],
    },
    data: { leaseUntil: new Date(now.getTime() + LEASE_MS), tries: { increment: 1 } },
  });
  if (claimed.count !== 1) return null;
  return runtime.db.fiscalEmission.findUnique({ where: { id } });
}

async function release(runtime: FiscalRuntime, id: string, data: Prisma.FiscalEmissionUpdateInput): Promise<void> {
  await runtime.db.fiscalEmission.update({ where: { id }, data: { ...data, leaseUntil: null } });
}

async function retryLater(runtime: FiscalRuntime, emission: FiscalEmission, error: string, delayMs = retryDelay(emission.tries)): Promise<void> {
  await release(runtime, emission.id, { error, nextTryAt: new Date(runtime.now().getTime() + delayMs) });
}

export async function pauseFiscal(db: Db | Tx, reason: string, at: Date): Promise<void> {
  await db.fiscalConfig.updateMany({ data: { pausedReason: reason, pausedAt: at } });
  await db.fiscalEmission.updateMany({ where: { state: 'pending' }, data: { state: 'parked', error: `Emissão pausada: ${reason}`, leaseUntil: null } });
}

export type DispatchOutcome = 'accepted' | 'invalid' | 'retry' | 'parked' | 'skipped';

export async function dispatchEmission(runtime: FiscalRuntime, id: string): Promise<DispatchOutcome> {
  const emission = await claim(runtime, id);
  if (!emission) return 'skipped';
  const config = await loadFiscalConfig(runtime.db);
  if (!config?.companyId || !config.apiKeyEnc) {
    await retryLater(runtime, emission, 'A loja ainda não está vinculada ao emissor fiscal.', BLOCKED_DELAY_MS);
    return 'retry';
  }
  if (config.pausedReason) {
    await release(runtime, emission.id, { state: 'parked', error: `Emissão pausada: ${config.pausedReason}` });
    return 'parked';
  }
  const key = companyKey(runtime, config);
  if (!key) {
    const reason = 'a chave do emissor fiscal não abre com a chave desta loja (banco copiado de outra loja?)';
    await pauseFiscal(runtime.db, reason, runtime.now());
    await release(runtime, emission.id, { state: 'parked', error: `Emissão pausada: ${reason}` });
    return 'parked';
  }
  if (!runtime.platform) {
    await retryLater(runtime, emission, 'O endereço do emissor fiscal não está configurado nesta instalação.', BLOCKED_DELAY_MS);
    return 'retry';
  }
  if (emission.environment !== config.environment) {
    await release(runtime, emission.id, { state: 'invalid', error: `A venda foi registrada para ${emission.environment} e a loja agora está em ${config.environment}. Emita de novo.` });
    return 'invalid';
  }
  if (emission.environment === 'producao' && !runtime.platform.productionAllowed) {
    await retryLater(runtime, emission, 'A emissão em produção não está liberada nesta instalação.', BLOCKED_DELAY_MS);
    return 'retry';
  }
  const motor = new MotorClient(runtime.platform.motorUrl, key, runtime.platform.timeoutMs);
  try {
    if (emission.sentAt) {
      const found = await motor.json<MotorNote>('GET', `/v1/notas?idIntegracao=${encodeURIComponent(emission.id)}`);
      if (found.status === 200) {
        await acceptNote(runtime, motor, emission.id, found.body);
        return 'accepted';
      }
      if (found.status !== 404) {
        await retryLater(runtime, emission, `Consulta ao emissor falhou (${found.status}): ${motorMessage(found.body)}`);
        return 'retry';
      }
    } else {
      await runtime.db.fiscalEmission.update({ where: { id: emission.id }, data: { sentAt: runtime.now() } });
    }
    const sent = await motor.json<MotorNote>('POST', '/v1/notas', emission.request);
    if (sent.status === 200 || sent.status === 202) {
      await acceptNote(runtime, motor, emission.id, sent.body);
      return 'accepted';
    }
    const code = (sent.body as { erro?: string }).erro;
    if (sent.status === 422 || code === 'id_integracao_em_uso' || sent.status === 400) {
      await release(runtime, emission.id, { state: 'invalid', error: motorMessage(sent.body) });
      return 'invalid';
    }
    if (code === 'empresa_nao_configurada' || sent.status === 401) {
      await retryLater(runtime, emission, `O emissor recusou: ${motorMessage(sent.body)}`, BLOCKED_DELAY_MS);
      return 'retry';
    }
    await retryLater(runtime, emission, `O emissor não aceitou agora (${sent.status}): ${motorMessage(sent.body)}`);
    return 'retry';
  } catch (error) {
    if (!(error instanceof MotorUnreachable)) throw error;
    await retryLater(runtime, emission, `Sem resposta do emissor: ${error.message}`);
    return 'retry';
  }
}

async function acceptNote(runtime: FiscalRuntime, motor: MotorClient, emissionId: string, note: MotorNote): Promise<void> {
  await applyNote(runtime, motor, emissionId, note);
  await release(runtime, emissionId, { state: 'accepted', error: null, nextTryAt: null });
}

function documentData(note: MotorNote, checkedAt: Date) {
  return {
    model: note.modelo,
    series: note.serie,
    number: Number(note.numero),
    accessKey: note.chave,
    environment: note.ambiente,
    status: note.situacao,
    contingency: note.emContingencia,
    sefazCode: note.codigoSefaz,
    reason: note.motivo,
    protocol: note.protocolo,
    receivedAt: note.recebidaEm ? new Date(note.recebidaEm) : null,
    substitutedBy: note.substituidaPor,
    motorUpdatedAt: new Date(note.atualizadaEm),
    checkedAt,
  };
}

export async function applyNote(runtime: FiscalRuntime, motor: MotorClient, emissionId: string, note: MotorNote, depth = 0): Promise<void> {
  const now = runtime.now();
  const existing = await runtime.db.fiscalDocument.findUnique({ where: { motorId: note.id } });
  if (!existing) {
    await runtime.db.fiscalDocument.create({ data: { emissionId, motorId: note.id, ...documentData(note, now) } });
  } else if (existing.motorUpdatedAt.getTime() <= new Date(note.atualizadaEm).getTime()) {
    await runtime.db.fiscalDocument.update({ where: { id: existing.id }, data: documentData(note, now) });
  } else {
    await runtime.db.fiscalDocument.update({ where: { id: existing.id }, data: { checkedAt: now } });
  }
  if (note.substituidaPor && depth < 3) {
    const known = await runtime.db.fiscalDocument.findUnique({ where: { motorId: note.substituidaPor }, select: { id: true } });
    if (!known) {
      const substitute = await motor.json<MotorNote>('GET', `/v1/notas/${encodeURIComponent(note.substituidaPor)}`);
      if (substitute.status === 200) await applyNote(runtime, motor, emissionId, substitute.body, depth + 1);
    }
  }
}

export async function refreshDocument(runtime: FiscalRuntime, motor: MotorClient, motorId: string): Promise<'updated' | 'unknown'> {
  const document = await runtime.db.fiscalDocument.findUnique({ where: { motorId }, select: { emissionId: true } });
  if (!document) return 'unknown';
  const fresh = await motor.json<MotorNote>('GET', `/v1/notas/${encodeURIComponent(motorId)}`);
  if (fresh.status !== 200) {
    await runtime.db.fiscalDocument.update({ where: { motorId }, data: { checkedAt: runtime.now() } });
    return 'unknown';
  }
  await applyNote(runtime, motor, document.emissionId, fresh.body);
  return 'updated';
}

export interface SweepResult {
  dispatched: number;
  refreshed: number;
}

export async function sweepFiscal(runtime: FiscalRuntime, limit = 20): Promise<SweepResult> {
  if ((await runtime.db.fiscalConfig.count({ where: { companyId: { not: null } } })) === 0) return { dispatched: 0, refreshed: 0 };
  const now = runtime.now();
  const due = await runtime.db.fiscalEmission.findMany({
    where: {
      state: 'pending',
      OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
      AND: [{ OR: [{ nextTryAt: null }, { nextTryAt: { lte: now } }] }],
    },
    orderBy: { createdAt: 'asc' },
    take: limit,
    select: { id: true },
  });
  let dispatched = 0;
  for (const emission of due) {
    if ((await dispatchEmission(runtime, emission.id)) !== 'skipped') dispatched += 1;
  }
  let refreshed = 0;
  const stale = await runtime.db.fiscalDocument.findMany({
    where: {
      checkedAt: { lt: new Date(now.getTime() - RECHECK_AFTER_MS) },
      OR: [{ status: { in: [...FISCAL_OPEN_STATUSES] } }, { status: 'substituida', createdAt: { gt: new Date(now.getTime() - SUBSTITUTED_WATCH_MS) } }],
    },
    orderBy: { checkedAt: 'asc' },
    take: limit,
    select: { motorId: true },
  });
  if (stale.length > 0) {
    const config = await loadFiscalConfig(runtime.db);
    const motor = config && !config.pausedReason ? motorFor(runtime, config) : null;
    if (motor) {
      for (const document of stale) {
        try {
          if ((await refreshDocument(runtime, motor, document.motorId)) === 'updated') refreshed += 1;
        } catch (error) {
          if (!(error instanceof MotorUnreachable)) throw error;
          break;
        }
      }
    }
  }
  return { dispatched, refreshed };
}
