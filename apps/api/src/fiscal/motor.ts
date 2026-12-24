import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';

export class MotorUnreachable extends Error {}

export interface MotorReply<T = Record<string, unknown>> {
  status: number;
  body: T;
}

export interface MotorFile {
  status: number;
  contentType: string;
  bytes: Buffer;
}

export type MotorStream =
  | { ok: true; status: number; headers: Headers; body: Readable }
  | { ok: false; status: number; body: { erro?: string; mensagem?: string } };

export interface MotorNote {
  id: string;
  idIntegracao: string | null;
  situacao: string;
  ambiente: string;
  modelo: number;
  serie: number;
  numero: number;
  chave: string;
  emContingencia: boolean;
  codigoSefaz: string | null;
  motivo: string | null;
  protocolo: string | null;
  recebidaEm: string | null;
  substituidaPor: string | null;
  atualizadaEm: string;
}

export type MotorFetch = (url: string, init: RequestInit) => Promise<Response>;

export class MotorClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly timeoutMs: number = 20_000,
    private readonly fetcher: MotorFetch = fetch,
  ) {}

  private async send(method: string, path: string, body?: unknown, timeoutMs = this.timeoutMs): Promise<Response> {
    try {
      return await this.fetcher(`${this.baseUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new MotorUnreachable(error instanceof Error ? error.message : String(error));
    }
  }

  async json<T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<MotorReply<T>> {
    const response = await this.send(method, path, body);
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      throw new MotorUnreachable(error instanceof Error ? error.message : String(error));
    }
    let parsed: unknown = {};
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { erro: 'resposta_ilegivel', mensagem: text.slice(0, 200) };
      }
    }
    return { status: response.status, body: parsed as T };
  }

  async stream(method: string, path: string, body: unknown, timeoutMs: number): Promise<MotorStream> {
    const response = await this.send(method, path, body, timeoutMs);
    if (response.ok && response.body) return { ok: true, status: response.status, headers: response.headers, body: Readable.fromWeb(response.body as WebReadableStream<Uint8Array>) };
    let text = '';
    try {
      text = await response.text();
    } catch (error) {
      throw new MotorUnreachable(error instanceof Error ? error.message : String(error));
    }
    let parsed: unknown = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { erro: 'resposta_ilegivel', mensagem: text.slice(0, 200) };
    }
    return { ok: false, status: response.status, body: parsed as { erro?: string; mensagem?: string } };
  }

  async file(path: string): Promise<MotorFile> {
    const response = await this.send('GET', path);
    try {
      return { status: response.status, contentType: response.headers.get('content-type') ?? 'application/octet-stream', bytes: Buffer.from(await response.arrayBuffer()) };
    } catch (error) {
      throw new MotorUnreachable(error instanceof Error ? error.message : String(error));
    }
  }
}

export function motorMessage(body: unknown): string {
  if (!body || typeof body !== 'object') return 'resposta sem detalhe';
  const record = body as { mensagem?: unknown; mensagens?: unknown; erro?: unknown };
  const list = Array.isArray(record.mensagens) ? record.mensagens.filter((item): item is string => typeof item === 'string') : [];
  if (list.length > 0) return list.join('; ');
  if (typeof record.mensagem === 'string') return record.mensagem;
  if (typeof record.erro === 'string') return record.erro;
  return 'resposta sem detalhe';
}
