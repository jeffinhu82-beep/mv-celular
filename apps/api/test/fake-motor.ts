import { randomBytes, randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { signWebhook } from '../src/fiscal/webhook.ts';

export const INTEGRATOR_TOKEN = 'mfi_teste_integrador';

export interface FakeCompany {
  id: string;
  cnpj: string;
  key: string;
  emitente: Record<string, unknown> | null;
  ambiente: string | null;
  serie: number | null;
  serieNfce: number | null;
  csc: { id: string; token: string } | null;
  webhookUrl: string | null;
  secret: string | null;
  certificate: string | null;
}

export interface FakeNote {
  id: string;
  companyId: string;
  idIntegracao: string;
  request: string;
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
  criadaEm: string;
  atualizadaEm: string;
}

export interface FakeEvent {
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
  criadoEm: string;
  atualizadoEm: string;
}

export type PostMode = 'accept' | 'unavailable' | 'invalid' | 'slow' | 'not_configured';
export type EventMode = 'accept' | 'unavailable';

function accessKey(cnpj: string, modelo: number, serie: number, numero: number, contingency: boolean): string {
  const body = `422612${cnpj}${modelo}${String(serie).padStart(3, '0')}${String(numero).padStart(9, '0')}${contingency ? '9' : '1'}${String(numero).padStart(8, '0')}`;
  return `${body}0`;
}

const CANCEL_WINDOW_MS = 30 * 60_000;
const EVENT_ROUTES: Record<string, { tipo: string; field: 'justificativa' | 'correcao'; min: number; max: number }> = {
  cancelamento: { tipo: 'cancelamento', field: 'justificativa', min: 15, max: 255 },
  inutilizacao: { tipo: 'inutilizacao', field: 'justificativa', min: 15, max: 255 },
  'cartas-correcao': { tipo: 'carta_correcao', field: 'correcao', min: 15, max: 1000 },
};

export async function startFakeMotor() {
  const companies = new Map<string, FakeCompany>();
  const notes = new Map<string, FakeNote>();
  const events = new Map<string, FakeEvent>();
  const numbering = new Map<string, number>();
  const posts: { companyId: string; body: Record<string, unknown> }[] = [];
  const eventPosts: { noteId: string; path: string; body: Record<string, unknown> }[] = [];
  const corrections: { noteId: string; nota: Record<string, unknown> }[] = [];
  const state = {
    mode: 'accept' as PostMode,
    eventMode: 'accept' as EventMode,
    slowMs: 1000,
    clock: Date.parse('2026-11-26T13:00:00Z'),
    alvo: 'simulador' as 'simulador' | 'oficial' | 'desconhecido',
    ambienteCalls: 0,
  };
  const tick = () => new Date((state.clock += 1000)).toISOString();
  const menuFiscal = {
    mode: 'accept' as 'accept' | 'paf_nao_configurado' | 'certificado_indisponivel' | 'periodo_grande_demais' | 'exportacao_grande_demais',
    posts: [] as { companyId: string; body: { de?: string; ate?: string; arquiteturaBanco: string; arquiteturaSistema: string; mercadorias?: string[]; estoque?: string[] } }[],
    exports: [] as { companyId: string; query: { modelo?: string; de?: string; ate?: string } }[],
    files: [] as { companyId: string; body: { arquivo: string; registros: string[]; arquiteturaBanco: string; arquiteturaSistema: string } }[],
  };

  const app = Fastify({ logger: false });
  const companyOf = (authorization: string | undefined) => {
    const key = authorization?.replace(/^Bearer /, '');
    return [...companies.values()].find((company) => company.key === key) ?? null;
  };
  const view = (note: FakeNote) => {
    const { companyId: _companyId, request: _request, ...rest } = note;
    return { ...rest, tentativas: 1 };
  };

  app.addHook('onRequest', async (req, reply) => {
    if (req.url.startsWith('/v1/admin/')) {
      if (req.headers.authorization !== `Bearer ${INTEGRATOR_TOKEN}`) return reply.code(401).send({ erro: 'nao_autenticado' });
    } else if (!companyOf(req.headers.authorization)) {
      return reply.code(401).send({ erro: 'nao_autenticado' });
    }
  });

  app.post<{ Body: { cnpj: string; emitente?: Record<string, unknown> } }>('/v1/admin/empresas', async (req, reply) => {
    if ([...companies.values()].some((company) => company.cnpj === req.body.cnpj)) return reply.code(409).send({ erro: 'empresa_ja_existe' });
    const company: FakeCompany = {
      id: randomUUID(),
      cnpj: req.body.cnpj,
      key: `mfk_${randomBytes(16).toString('hex')}`,
      emitente: req.body.emitente ?? null,
      ambiente: null,
      serie: null,
      serieNfce: null,
      csc: null,
      webhookUrl: null,
      secret: null,
      certificate: null,
    };
    companies.set(company.id, company);
    return reply.code(201).send({ empresa: { id: company.id, cnpj: company.cnpj }, chaveApi: company.key });
  });
  app.get<{ Params: { id: string } }>('/v1/admin/empresas/:id', async (req, reply) => {
    const company = companies.get(req.params.id);
    if (!company) return reply.code(404).send({ erro: 'empresa_nao_encontrada' });
    return {
      id: company.id,
      configuracao: { ambiente: company.ambiente, temCsc: company.csc !== null },
      certificado: company.certificate ? { validoAte: '2027-12-31T00:00:00.000Z' } : null,
    };
  });
  app.put<{ Params: { id: string }; Body: { emitente: Record<string, unknown> } }>('/v1/admin/empresas/:id/emitente', async (req, reply) => {
    const company = companies.get(req.params.id);
    if (!company) return reply.code(404).send({ erro: 'empresa_nao_encontrada' });
    company.emitente = req.body.emitente;
    return { id: company.id };
  });
  app.put<{ Params: { id: string }; Body: { ambiente: string; serie: number; nfce?: { serie: number }; csc?: { id: string; token: string } | null } }>(
    '/v1/admin/empresas/:id/configuracao',
    async (req, reply) => {
      const company = companies.get(req.params.id);
      if (!company) return reply.code(404).send({ erro: 'empresa_nao_encontrada' });
      company.ambiente = req.body.ambiente;
      company.serie = req.body.serie;
      company.serieNfce = req.body.nfce?.serie ?? company.serieNfce;
      if (req.body.csc !== undefined) company.csc = req.body.csc;
      return { id: company.id };
    },
  );
  app.put<{ Params: { id: string }; Body: { url: string } }>('/v1/admin/empresas/:id/webhook', async (req, reply) => {
    const company = companies.get(req.params.id);
    if (!company) return reply.code(404).send({ erro: 'empresa_nao_encontrada' });
    company.webhookUrl = req.body.url;
    company.secret ??= `whsec_${randomBytes(32).toString('base64')}`;
    return { url: company.webhookUrl, segredo: company.secret };
  });
  app.put<{ Params: { id: string }; Body: { pfxBase64: string; senha: string } }>('/v1/admin/empresas/:id/certificado', async (req, reply) => {
    const company = companies.get(req.params.id);
    if (!company) return reply.code(404).send({ erro: 'empresa_nao_encontrada' });
    company.certificate = req.body.pfxBase64;
    return { cnpj: company.cnpj, cpf: null, titular: 'EMPRESA FICTICIA LTDA', validoAte: '2027-12-31T00:00:00.000Z' };
  });

  app.post<{ Body: { idIntegracao: string; modelo: number; nota: Record<string, unknown> } }>('/v1/notas', async (req, reply) => {
    const company = companyOf(req.headers.authorization)!;
    posts.push({ companyId: company.id, body: req.body as unknown as Record<string, unknown> });
    if (state.mode === 'unavailable') return reply.code(503).header('retry-after', '10').send({ erro: 'motor_indisponivel', mensagem: 'motor fora do ar' });
    if (state.mode === 'invalid') return reply.code(422).send({ erro: 'nota_invalida', mensagem: 'a nota tem campos inválidos', mensagens: ['itens[0].ncm: NCM inexistente'] });
    if (state.mode === 'not_configured') return reply.code(409).send({ erro: 'empresa_nao_configurada', mensagem: 'cadastre o certificado' });
    const serialized = JSON.stringify(req.body.nota);
    const existing = [...notes.values()].find((note) => note.companyId === company.id && note.idIntegracao === req.body.idIntegracao);
    if (existing) {
      if (existing.request !== serialized) return reply.code(409).send({ erro: 'id_integracao_em_uso', nota: view(existing) });
      return reply.code(200).send(view(existing));
    }
    const modelo = req.body.modelo === 55 ? 55 : 65;
    const serie = modelo === 55 ? (company.serie ?? 1) : (company.serieNfce ?? 1);
    const counterKey = `${company.id}:${company.ambiente}:${modelo}:${serie}`;
    const numero = (numbering.get(counterKey) ?? 0) + 1;
    numbering.set(counterKey, numero);
    const at = tick();
    const note: FakeNote = {
      id: randomUUID(),
      companyId: company.id,
      idIntegracao: req.body.idIntegracao,
      request: serialized,
      situacao: 'enfileirada',
      ambiente: company.ambiente ?? 'homologacao',
      modelo,
      serie,
      numero,
      chave: accessKey(company.cnpj, modelo, serie, numero, false),
      emContingencia: false,
      codigoSefaz: null,
      motivo: null,
      protocolo: null,
      recebidaEm: null,
      substituidaPor: null,
      criadaEm: at,
      atualizadaEm: at,
    };
    notes.set(note.id, note);
    if (state.mode === 'slow') await new Promise((resolve) => setTimeout(resolve, state.slowMs));
    return reply.code(202).send(view(note));
  });
  app.get('/v1/ambiente', async (_req, reply) => {
    state.ambienteCalls += 1;
    if (state.alvo === 'desconhecido') return reply.code(503).send({ erro: 'alvo_desconhecido', mensagem: 'o motor não respondeu' });
    return { alvo: state.alvo };
  });
  app.get<{ Querystring: { idIntegracao?: string } }>('/v1/notas', async (req, reply) => {
    const company = companyOf(req.headers.authorization)!;
    if (req.query.idIntegracao !== undefined) {
      const found = [...notes.values()].filter((note) => note.companyId === company.id && note.idIntegracao === req.query.idIntegracao).at(-1);
      if (!found) return reply.code(404).send({ erro: 'nota_nao_encontrada' });
      return view(found);
    }
    return { notas: [...notes.values()].filter((note) => note.companyId === company.id).map(view) };
  });
  app.get<{ Params: { id: string } }>('/v1/notas/:id', async (req, reply) => {
    const company = companyOf(req.headers.authorization)!;
    const note = notes.get(req.params.id);
    if (!note || note.companyId !== company.id) return reply.code(404).send({ erro: 'nota_nao_encontrada' });
    return view(note);
  });
  app.get<{ Params: { id: string } }>('/v1/notas/:id/pdf', async (req, reply) => {
    const company = companyOf(req.headers.authorization)!;
    const note = notes.get(req.params.id);
    if (!note || note.companyId !== company.id) return reply.code(404).send({ erro: 'nota_nao_encontrada' });
    if (note.situacao !== 'autorizada' && !note.emContingencia) return reply.code(409).send({ erro: 'sem_danfce' });
    return reply.header('content-type', 'application/pdf').send(Buffer.from(`%PDF-1.4 DANFCE ${note.chave}`));
  });
  app.get<{ Params: { id: string } }>('/v1/notas/:id/xml', async (req, reply) => {
    const company = companyOf(req.headers.authorization)!;
    const note = notes.get(req.params.id);
    if (!note || note.companyId !== company.id) return reply.code(404).send({ erro: 'nota_nao_encontrada' });
    return reply.header('content-type', 'application/xml').send(`<nfeProc><chNFe>${note.chave}</chNFe></nfeProc>`);
  });

  const ownNote = (authorization: string | undefined, id: string) => {
    const company = companyOf(authorization)!;
    const note = notes.get(id);
    return note && note.companyId === company.id ? note : null;
  };
  const noteEvents = (noteId: string) => [...events.values()].filter((event) => event.notaId === noteId);
  const eventView = (event: FakeEvent) => event;
  const refusal = (reply: { code: (status: number) => { send: (body: unknown) => unknown } }, erro: string, mensagem: string, evento?: FakeEvent) =>
    reply.code(409).send({ erro, mensagem, ...(evento ? { evento: eventView(evento) } : {}) });

  app.post<{ Params: { id: string; kind: string }; Body: Record<string, string> }>('/v1/notas/:id/:kind', async (req, reply) => {
    const route = EVENT_ROUTES[req.params.kind];
    if (!route && req.params.kind !== 'correcao') return reply.code(404).send({ erro: 'rota_nao_encontrada' });
    const note = ownNote(req.headers.authorization, req.params.id);
    if (!note) return reply.code(404).send({ erro: 'nota_nao_encontrada', mensagem: 'nota não encontrada' });
    if (state.eventMode === 'unavailable') return reply.code(503).send({ erro: 'motor_indisponivel', mensagem: 'motor fora do ar' });
    if (req.params.kind === 'correcao') {
      if (!note.emContingencia || note.situacao !== 'rejeitada') return refusal(reply, 'nota_nao_corrigivel', 'só NFC-e de contingência rejeitada é corrigida');
      const body = req.body as unknown as { nota: Record<string, unknown> };
      corrections.push({ noteId: note.id, nota: body.nota });
      note.request = JSON.stringify(body.nota);
      Object.assign(note, { situacao: 'enfileirada', codigoSefaz: null, motivo: null, atualizadaEm: tick() });
      return reply.code(202).send(view(note));
    }
    const texto = String(req.body?.[route!.field] ?? '');
    eventPosts.push({ noteId: note.id, path: req.params.kind, body: req.body });
    if (texto.length < route!.min || texto.length > route!.max) return reply.code(400).send({ erro: 'texto_invalido', mensagem: `o texto precisa ter de ${route!.min} a ${route!.max} caracteres` });
    const existing = noteEvents(note.id);
    const same = existing.find((event) => event.tipo === route!.tipo && event.texto === texto && event.situacao !== 'rejeitado');
    if (same) return reply.code(200).send(eventView(same));
    const running = existing.find((event) => event.situacao === 'pendente' || event.situacao === 'bloqueado');
    if (running) return refusal(reply, 'evento_em_andamento', 'já existe um evento em andamento para esta nota', running);
    if (note.situacao === 'cancelada') return refusal(reply, 'nota_cancelada', 'a nota já está cancelada');
    if (route!.tipo === 'cancelamento') {
      const pendingContingency = note.emContingencia && (note.situacao === 'enfileirada' || note.situacao === 'bloqueada');
      if (note.situacao !== 'autorizada' && !pendingContingency) return refusal(reply, 'nota_nao_autorizada', 'a nota não está autorizada');
      if (note.modelo === 65 && note.recebidaEm && state.clock - Date.parse(note.recebidaEm) > CANCEL_WINDOW_MS) {
        return refusal(reply, 'prazo_de_cancelamento_vencido', 'o prazo de cancelamento da NFC-e (30 minutos) já passou');
      }
    }
    if (route!.tipo === 'inutilizacao') {
      if (note.emContingencia) return refusal(reply, 'nfce_de_contingencia', 'NFC-e de contingência não é inutilizada; corrija e reenvie');
      if (note.situacao !== 'rejeitada') return refusal(reply, 'nota_nao_rejeitada', 'só nota rejeitada tem o número inutilizado');
    }
    if (route!.tipo === 'carta_correcao') {
      if (note.modelo === 65) return refusal(reply, 'nfce_sem_carta_de_correcao', 'NFC-e não aceita carta de correção');
      if (note.situacao !== 'autorizada') return refusal(reply, 'nota_nao_autorizada', 'a nota não está autorizada');
    }
    const at = tick();
    const event: FakeEvent = {
      id: randomUUID(),
      notaId: note.id,
      tipo: route!.tipo,
      sequencia: existing.filter((other) => other.tipo === route!.tipo).length + 1,
      texto,
      situacao: 'pendente',
      codigoSefaz: null,
      motivo: null,
      protocolo: null,
      registradoEm: null,
      criadoEm: at,
      atualizadoEm: at,
    };
    events.set(event.id, event);
    return reply.code(202).send(eventView(event));
  });
  app.get<{ Params: { id: string } }>('/v1/notas/:id/eventos', async (req, reply) => {
    const note = ownNote(req.headers.authorization, req.params.id);
    if (!note) return reply.code(404).send({ erro: 'nota_nao_encontrada' });
    return { eventos: noteEvents(note.id).map(eventView) };
  });
  app.get<{ Params: { id: string; eventId: string } }>('/v1/notas/:id/eventos/:eventId', async (req, reply) => {
    const note = ownNote(req.headers.authorization, req.params.id);
    const event = events.get(req.params.eventId);
    if (!note || !event || event.notaId !== note.id) return reply.code(404).send({ erro: 'evento_nao_encontrado' });
    return eventView(event);
  });

  app.post<{ Body: { de?: string; ate?: string; arquiteturaBanco: string; arquiteturaSistema: string; mercadorias?: string[]; estoque?: string[] } }>('/v1/menu-fiscal/registros-do-paf', async (req, reply) => {
    const company = companyOf(req.headers.authorization)!;
    menuFiscal.posts.push({ companyId: company.id, body: req.body });
    if (menuFiscal.mode !== 'accept') return reply.code(menuFiscal.mode === 'periodo_grande_demais' ? 422 : 409).send({ erro: menuFiscal.mode, mensagem: menuFiscal.mode });
    const lines = [...(req.body.mercadorias ?? []), ...(req.body.estoque ?? [])];
    const invalid = (req.body.mercadorias ?? []).some((line) => !/^P2[\x20-\x7E]{174}$/.test(line)) || (req.body.estoque ?? []).some((line) => !/^E2[\x20-\x7E]{149}$/.test(line));
    if (invalid) return reply.code(400).send({ erro: 'requisicao_invalida', mensagem: 'registro fora do leiaute' });
    const content = Buffer.from(lines.join('\r\n'), 'latin1').toString('base64');
    const xml = `<?xml version="1.0" encoding="UTF-8"?><menuFiscal xmlns="http://www.sef.sc.gov.br/nfce"><arquivo nroArquivo="I" arqBD="${req.body.arquiteturaBanco}" arqSist="${req.body.arquiteturaSistema}"><![CDATA[${content}]]></arquivo><Signature/></menuFiscal>`;
    return reply.code(200).type('application/xml; charset=utf-8').header('content-disposition', 'attachment; filename="menu-fiscal-I.xml"').send(xml);
  });
  app.post<{ Body: { arquivo: string; registros: string[]; arquiteturaBanco: string; arquiteturaSistema: string } }>('/v1/menu-fiscal/arquivos', async (req, reply) => {
    const company = companyOf(req.headers.authorization)!;
    menuFiscal.files.push({ companyId: company.id, body: req.body });
    if (menuFiscal.mode === 'paf_nao_configurado' || menuFiscal.mode === 'certificado_indisponivel') return reply.code(409).send({ erro: menuFiscal.mode, mensagem: menuFiscal.mode });
    if (!['II', 'III', 'IV', 'V'].includes(req.body.arquivo) || req.body.registros.some((line) => !/^[\x20-\x7E]+$/.test(line))) {
      return reply.code(400).send({ erro: 'requisicao_invalida', mensagem: 'registro fora do leiaute' });
    }
    const content = Buffer.from(req.body.registros.length > 0 ? req.body.registros.join('\r\n') + '\r\n' : 'SEM INFORMACOES', 'latin1').toString('base64');
    const xml = `<?xml version="1.0" encoding="UTF-8"?><menuFiscal xmlns="http://www.sef.sc.gov.br/nfce"><arquivo nroArquivo="${req.body.arquivo}" arqBD="${req.body.arquiteturaBanco}" arqSist="${req.body.arquiteturaSistema}"><![CDATA[${content}]]></arquivo><Signature/></menuFiscal>`;
    return reply.code(200).type('application/xml; charset=utf-8').header('content-disposition', `attachment; filename="menu-fiscal-${req.body.arquivo}.xml"`).send(xml);
  });
  app.get<{ Querystring: { modelo?: string; de?: string; ate?: string } }>('/v1/notas/exportacao', async (req, reply) => {
    const company = companyOf(req.headers.authorization)!;
    menuFiscal.exports.push({ companyId: company.id, query: req.query });
    if (menuFiscal.mode === 'exportacao_grande_demais') return reply.code(422).send({ erro: 'exportacao_grande_demais', mensagem: 'muitos arquivos' });
    const zip = Buffer.concat([Buffer.from('PK\x05\x06', 'latin1'), Buffer.alloc(18)]);
    return reply.code(200).type('application/zip').header('x-total-arquivos', '0').header('content-disposition', 'attachment; filename="notas.zip"').send(zip);
  });

  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

  const update = (noteId: string, patch: Partial<FakeNote>) => {
    const note = notes.get(noteId)!;
    Object.assign(note, patch, { atualizadaEm: tick() });
    return note;
  };

  return {
    url,
    state,
    companies,
    notes,
    posts,
    menuFiscal,
    close: () => app.close(),
    companyByCnpj: (cnpj: string) => [...companies.values()].find((company) => company.cnpj === cnpj) ?? null,
    noteByIntegration: (idIntegracao: string) => [...notes.values()].filter((note) => note.idIntegracao === idIntegracao),
    events,
    eventPosts,
    corrections,
    eventsOf: (noteId: string) => [...events.values()].filter((event) => event.notaId === noteId),
    registerEvent: (eventId: string) => {
      const event = events.get(eventId)!;
      const at = tick();
      Object.assign(event, { situacao: 'registrado', codigoSefaz: '135', motivo: 'Evento registrado e vinculado a NF-e', protocolo: '142260000000099', registradoEm: at, atualizadoEm: at });
      if (event.tipo === 'cancelamento') update(event.notaId, { situacao: 'cancelada' });
      if (event.tipo === 'inutilizacao') update(event.notaId, { situacao: 'inutilizada' });
      return event;
    },
    resolveOriginal: (noteId: string, tipo: 'cancelamento_substituicao' | 'inutilizacao') => {
      const at = tick();
      const event: FakeEvent = {
        id: randomUUID(),
        notaId: noteId,
        tipo,
        sequencia: 1,
        texto: 'NFC-E SUBSTITUIDA PELA EMITIDA EM CONTINGENCIA OFF-LINE',
        situacao: 'registrado',
        codigoSefaz: tipo === 'inutilizacao' ? '102' : '135',
        motivo: 'Evento registrado e vinculado a NF-e',
        protocolo: '142260000000098',
        registradoEm: at,
        criadoEm: at,
        atualizadoEm: at,
      };
      events.set(event.id, event);
      update(noteId, { situacao: tipo === 'inutilizacao' ? 'inutilizada' : 'cancelada' });
      return event;
    },
    rejectEvent: (eventId: string) => {
      const event = events.get(eventId)!;
      Object.assign(event, { situacao: 'rejeitado', codigoSefaz: '501', motivo: 'Rejeição: Prazo de cancelamento superior ao previsto na Legislação', atualizadoEm: tick() });
      return event;
    },
    eventWebhook: (companyId: string, type: string, event: FakeEvent, options: { id?: string; timestamp?: number } = {}) => {
      const company = companies.get(companyId)!;
      const note = notes.get(event.notaId)!;
      const id = options.id ?? `msg_${randomUUID()}`;
      const timestamp = options.timestamp ?? Math.floor(Date.parse('2026-11-26T13:00:00Z') / 1000);
      const body = JSON.stringify({ type, timestamp: new Date(timestamp * 1000).toISOString(), data: { ...event, nota: { id: note.id, chave: note.chave, situacao: note.situacao } } });
      return {
        id,
        body,
        headers: { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': String(timestamp), 'webhook-signature': signWebhook(company.secret!, id, timestamp, body) },
      };
    },
    authorize: (noteId: string) => update(noteId, { situacao: 'autorizada', codigoSefaz: '100', motivo: 'Autorizado o uso da NF-e', protocolo: '142260000000001', recebidaEm: new Date(state.clock).toISOString() }),
    reject: (noteId: string) => update(noteId, { situacao: 'rejeitada', codigoSefaz: '778', motivo: 'Rejeição: Informado NCM inexistente' }),
    contingency: (noteId: string) => {
      const original = notes.get(noteId)!;
      const company = companies.get(original.companyId)!;
      const counterKey = `${company.id}:${company.ambiente}:${original.modelo}:${original.serie}`;
      const numero = (numbering.get(counterKey) ?? 0) + 1;
      numbering.set(counterKey, numero);
      const at = tick();
      const substitute: FakeNote = {
        ...original,
        id: randomUUID(),
        numero,
        chave: accessKey(company.cnpj, original.modelo, original.serie, numero, true),
        emContingencia: true,
        situacao: 'enfileirada',
        criadaEm: at,
        atualizadaEm: at,
      };
      notes.set(substitute.id, substitute);
      update(noteId, { situacao: 'substituida', substituidaPor: substitute.id });
      return substitute;
    },
    webhook: (companyId: string, type: string, note: FakeNote, options: { id?: string; secret?: string; timestamp?: number } = {}) => {
      const company = companies.get(companyId)!;
      const id = options.id ?? `msg_${randomUUID()}`;
      const timestamp = options.timestamp ?? Math.floor(Date.parse('2026-11-26T13:00:00Z') / 1000);
      const body = JSON.stringify({ type, timestamp: new Date(timestamp * 1000).toISOString(), data: { id: note.id, chave: note.chave, situacao: note.situacao } });
      return {
        id,
        body,
        headers: {
          'content-type': 'application/json',
          'webhook-id': id,
          'webhook-timestamp': String(timestamp),
          'webhook-signature': signWebhook(options.secret ?? company.secret!, id, timestamp, body),
        },
      };
    },
  };
}

export type FakeMotor = Awaited<ReturnType<typeof startFakeMotor>>;
