import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Deps } from '../deps.ts';
import { AppError } from '../lib/errors.ts';
import { applyMotorEvent, type MotorEvent } from './actions.ts';
import { applyNote, fiscalRuntime, loadFiscalConfig } from './emission.ts';
import { MotorClient, MotorUnreachable, type MotorNote } from './motor.ts';
import { openFiscalSecret, type FiscalSecretField } from './secrets.ts';

export const WEBHOOK_PATH = '/api/fiscal/webhook';
export const WEBHOOK_TOLERANCE_SECONDS = 300;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type WebhookCheck = 'ok' | 'missing' | 'stale' | 'bad_signature';

function header(req: Pick<FastifyRequest, 'headers'>, name: string): string | null {
  const value = req.headers[name];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function signWebhook(secret: string, id: string, timestamp: number, body: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  return `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.${body}`, 'utf8').digest('base64')}`;
}

export function verifyWebhook(secret: string, headers: { id: string | null; timestamp: string | null; signature: string | null }, body: string, nowSeconds: number): WebhookCheck {
  if (!headers.id || !headers.timestamp || !headers.signature || !/^\d{1,12}$/.test(headers.timestamp)) return 'missing';
  const timestamp = Number(headers.timestamp);
  if (Math.abs(nowSeconds - timestamp) > WEBHOOK_TOLERANCE_SECONDS) return 'stale';
  const expected = Buffer.from(signWebhook(secret, headers.id, timestamp, body).slice(3), 'base64');
  for (const candidate of headers.signature.split(' ')) {
    const [version, value] = candidate.split(',', 2);
    if (version !== 'v1' || !value) continue;
    const given = Buffer.from(value, 'base64');
    if (given.length === expected.length && timingSafeEqual(given, expected)) return 'ok';
  }
  return 'bad_signature';
}

interface WebhookEvent {
  type?: unknown;
  data?: { id?: unknown; chave?: unknown; nota?: { id?: unknown; chave?: unknown } };
}

function noteRef(event: WebhookEvent): { motorId: string | null; accessKey: string | null } {
  const data = event.data ?? {};
  const type = typeof event.type === 'string' ? event.type : '';
  const source = type.startsWith('nota.') ? data : data.nota;
  return {
    motorId: typeof source?.id === 'string' ? source.id : null,
    accessKey: typeof source?.chave === 'string' ? source.chave : null,
  };
}

export async function registerFiscalWebhook(app: FastifyInstance, deps: Deps): Promise<void> {
  await app.register(async (scope) => {
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body));
    scope.post(WEBHOOK_PATH, async (req, reply) => {
      const runtime = fiscalRuntime(deps);
      const body = typeof req.body === 'string' ? req.body : '';
      const config = await loadFiscalConfig(deps.db);
      if (!config?.companyId || !config.webhookSecretEnc) throw new AppError(404, 'Esta loja não recebe avisos fiscais.', 'FISCAL_NOT_LINKED');
      const open = (sealed: string, field: FiscalSecretField) => openFiscalSecret(sealed, runtime.secretKey, runtime.slug, config.companyId!, field);
      const secret = open(config.webhookSecretEnc, 'webhookSecret');
      if (!secret) throw new AppError(401, 'Assinatura não confere.', 'WEBHOOK_SIGNATURE');
      const check = verifyWebhook(
        secret,
        { id: header(req, 'webhook-id'), timestamp: header(req, 'webhook-timestamp'), signature: header(req, 'webhook-signature') },
        body,
        Math.floor(runtime.now().getTime() / 1000),
      );
      if (check !== 'ok') throw new AppError(401, 'Assinatura não confere.', 'WEBHOOK_SIGNATURE');
      const eventId = header(req, 'webhook-id')!;
      if (await deps.db.fiscalWebhookEvent.findUnique({ where: { id: eventId }, select: { id: true } })) {
        return reply.status(200).send({ ok: true, outcome: 'duplicate' });
      }
      let event: WebhookEvent;
      try {
        event = JSON.parse(body) as WebhookEvent;
      } catch {
        throw new AppError(400, 'Corpo ilegível.', 'WEBHOOK_BODY');
      }
      const type = typeof event.type === 'string' ? event.type.slice(0, 80) : 'desconhecido';
      const { motorId, accessKey } = noteRef(event);
      const record = async (outcome: string) => {
        await deps.db.fiscalWebhookEvent.upsert({ where: { id: eventId }, create: { id: eventId, type, outcome, motorId }, update: {} });
        return reply.status(200).send({ ok: true, outcome });
      };
      if (!motorId) return record('ignored');
      if (accessKey && config.cnpj && accessKey.slice(6, 20) !== config.cnpj) {
        req.log.warn({ type, eventId }, 'aviso fiscal de outra empresa recusado');
        return record('foreign');
      }
      const key = config.apiKeyEnc ? open(config.apiKeyEnc, 'apiKey') : null;
      if (!key || !runtime.platform) throw new AppError(503, 'Emissor fiscal indisponível nesta loja.', 'FISCAL_UNAVAILABLE');
      const motor = new MotorClient(runtime.platform.motorUrl, key, runtime.platform.timeoutMs);
      let fresh;
      try {
        fresh = await motor.json<MotorNote>('GET', `/v1/notas/${encodeURIComponent(motorId)}`);
      } catch (error) {
        if (error instanceof MotorUnreachable) throw new AppError(503, 'Emissor fiscal sem resposta.', 'FISCAL_UNAVAILABLE');
        throw error;
      }
      if (fresh.status === 404) return record('foreign');
      if (fresh.status !== 200) throw new AppError(503, 'Emissor fiscal sem resposta.', 'FISCAL_UNAVAILABLE');
      const note = fresh.body;
      const known = await deps.db.fiscalDocument.findUnique({ where: { motorId: note.id }, select: { emissionId: true } });
      const emissionId =
        known?.emissionId ??
        (note.idIntegracao && UUID.test(note.idIntegracao)
          ? (await deps.db.fiscalEmission.findUnique({ where: { id: note.idIntegracao }, select: { id: true } }))?.id
          : undefined);
      if (!emissionId) return record('orphan');
      const motorEventId = !type.startsWith('nota.') && typeof event.data?.id === 'string' ? event.data.id : null;
      let motorEvent: MotorEvent | null = null;
      if (motorEventId) {
        try {
          const fresh = await motor.json<MotorEvent>('GET', `/v1/notas/${encodeURIComponent(note.id)}/eventos/${encodeURIComponent(motorEventId)}`);
          if (fresh.status === 200) motorEvent = fresh.body;
        } catch (error) {
          if (error instanceof MotorUnreachable) throw new AppError(503, 'Emissor fiscal sem resposta.', 'FISCAL_UNAVAILABLE');
          throw error;
        }
      }
      await applyNote(runtime, motor, emissionId, note);
      if (motorEvent) await applyMotorEvent(deps.db, motorEvent, runtime.now());
      await deps.db.fiscalEmission.updateMany({ where: { id: emissionId, state: 'pending' }, data: { state: 'accepted', error: null, nextTryAt: null } });
      return record('applied');
    });
  });
}
