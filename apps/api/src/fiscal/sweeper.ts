import type { Deps } from '../deps.ts';
import { audit } from '../lib/audit.ts';
import { sweepStoreFiscal } from './actions.ts';
import { davAgingChanged, davAgingGate, runDavAging } from './dav-aging.ts';
import { fiscalRuntime } from './emission.ts';

export const SWEEP_INTERVAL_MS = 15_000;
export const DAV_AGING_INTERVAL_MS = 3_600_000;

export interface SweepLog {
  info(details: object, message: string): void;
  error(details: object, message: string): void;
}

export async function sweepDavAging(deps: Deps, lastRun: Map<string, number>, log: SweepLog): Promise<void> {
  if (!deps.config.fiscal?.davAutoEmission) return;
  const runtime = fiscalRuntime(deps);
  const now = runtime.now().getTime();
  const previous = lastRun.get(runtime.slug);
  if (previous !== undefined && now - previous < DAV_AGING_INTERVAL_MS) return;
  lastRun.set(runtime.slug, now);
  const gate = await davAgingGate(runtime);
  if (!gate.ok) return;
  const result = await runDavAging(runtime, gate, { userId: null });
  if (!davAgingChanged(result)) return;
  await audit(deps.db, {
    userId: null,
    action: 'dav.aging_run',
    entity: 'Dav',
    after: { emitted: result.emitted.length, reconciled: result.reconciled.length, reopened: result.reopened.length, held: result.held.length, failed: result.failed.length },
  });
  log.info({ ...result }, 'DAV com mais de 180 dias');
}

export async function sweepStore(deps: Deps, log: SweepLog, agingRuns: Map<string, number> = new Map()): Promise<void> {
  if (!deps.config.fiscal) return;
  try {
    const result = await sweepStoreFiscal(fiscalRuntime(deps));
    if (result.dispatched + result.refreshed + result.events > 0) log.info({ ...result }, 'varredura fiscal');
    await sweepDavAging(deps, agingRuns, log);
  } catch (error) {
    log.error({ err: error }, 'varredura fiscal falhou');
  }
}

export function startFiscalSweeper(deps: Deps, log: SweepLog, intervalMs = SWEEP_INTERVAL_MS): () => Promise<void> {
  let running: Promise<void> | null = null;
  let stopped = false;
  const agingRuns = new Map<string, number>();
  const timer = setInterval(() => {
    if (running || stopped) return;
    running = sweepStore(deps, log, agingRuns)
      .finally(() => {
        running = null;
      });
  }, intervalMs);
  timer.unref();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await running;
  };
}
