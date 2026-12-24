import { FISCAL_SITUATION_LABELS, NFCE_CANCEL_WINDOW_MINUTES, voidDeadlineDay, type FiscalSituation } from '@loja/shared';
import type { FiscalDocument, FiscalEmission, FiscalEvent } from '../generated/prisma/client.ts';

export interface FiscalEventView {
  id: string;
  kind: string;
  status: string;
  text: string;
  sequence: number | null;
  sefazCode: string | null;
  result: string | null;
  protocol: string | null;
  registeredAt: Date | null;
  createdAt: Date;
}

export interface FiscalDocumentActions {
  cancel: boolean;
  cancelUntil: Date | null;
  voidNumber: boolean;
  voidUntil: string | null;
  correct: boolean;
  correctionLetter: boolean;
}

export interface FiscalDocumentView {
  id: string;
  model: number;
  series: number;
  number: number;
  accessKey: string;
  environment: string;
  status: string;
  contingency: boolean;
  reason: string | null;
  sefazCode: string | null;
  protocol: string | null;
  receivedAt: Date | null;
  printable: boolean;
  hasXml: boolean;
  events: FiscalEventView[];
  actions: FiscalDocumentActions;
}

export interface FiscalSummary {
  situation: FiscalSituation;
  label: string;
  message: string | null;
  attempt: number | null;
  model: number | null;
  current: FiscalDocumentView | null;
  documents: FiscalDocumentView[];
  canReissue: boolean;
}

type DocumentWithEvents = FiscalDocument & { events?: FiscalEvent[] };
type EmissionWithDocuments = FiscalEmission & { documents: DocumentWithEvents[] };

const XML_STATUSES = new Set(['autorizada', 'denegada', 'cancelada']);
const EVENT_IN_PROGRESS = new Set(['pendente', 'bloqueado']);
const NOT_YET_AUTHORIZED = new Set(['enfileirada', 'bloqueada']);

function eventView(event: FiscalEvent): FiscalEventView {
  return {
    id: event.id,
    kind: event.kind,
    status: event.status,
    text: event.text,
    sequence: event.sequence,
    sefazCode: event.sefazCode,
    result: event.result,
    protocol: event.protocol,
    registeredAt: event.registeredAt,
    createdAt: event.createdAt,
  };
}

function sortedEvents(document: DocumentWithEvents): FiscalEvent[] {
  return [...(document.events ?? [])].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

export function cancelDeadline(document: Pick<FiscalDocument, 'model' | 'receivedAt'>): Date | null {
  if (document.model !== 65 || !document.receivedAt) return null;
  return new Date(document.receivedAt.getTime() + NFCE_CANCEL_WINDOW_MINUTES * 60_000);
}

export function eventInProgress(document: DocumentWithEvents): FiscalEvent | null {
  return sortedEvents(document).find((event) => EVENT_IN_PROGRESS.has(event.status)) ?? null;
}

function documentActions(document: DocumentWithEvents): FiscalDocumentActions {
  const busy = eventInProgress(document) !== null;
  const voided = (document.events ?? []).some((event) => event.kind === 'inutilizacao' && event.status === 'registrado');
  const pendingContingency = document.contingency && NOT_YET_AUTHORIZED.has(document.status);
  const voidNumber = !busy && !voided && document.status === 'rejeitada' && !document.contingency;
  return {
    cancel: !busy && (document.status === 'autorizada' || pendingContingency),
    cancelUntil: document.status === 'autorizada' ? cancelDeadline(document) : null,
    voidNumber,
    voidUntil: voidNumber ? voidDeadlineDay(document.accessKey) : null,
    correct: !busy && document.status === 'rejeitada' && document.contingency,
    correctionLetter: !busy && document.model === 55 && document.status === 'autorizada',
  };
}

export function documentView(document: DocumentWithEvents): FiscalDocumentView {
  const contingencyPrint = document.contingency && ['enfileirada', 'bloqueada', 'rejeitada'].includes(document.status);
  return {
    id: document.id,
    model: document.model,
    series: document.series,
    number: document.number,
    accessKey: document.accessKey,
    environment: document.environment,
    status: document.status,
    contingency: document.contingency,
    reason: document.reason,
    sefazCode: document.sefazCode,
    protocol: document.protocol,
    receivedAt: document.receivedAt,
    printable: document.status === 'autorizada' || contingencyPrint,
    hasXml: XML_STATUSES.has(document.status) || contingencyPrint,
    events: sortedEvents(document).map(eventView),
    actions: documentActions(document),
  };
}

function documentSituation(emission: FiscalEmission, current: DocumentWithEvents | null): FiscalSituation {
  if (emission.state === 'withdrawn') return 'withdrawn';
  if (emission.state === 'parked') return 'paused';
  if (emission.state === 'invalid') return 'refused';
  if (emission.state === 'pending' || !current) return 'sending';
  switch (current.status) {
    case 'autorizada':
      return 'authorized';
    case 'enfileirada':
      return current.contingency ? 'contingency' : 'sending';
    case 'bloqueada':
      return current.contingency ? 'contingency' : 'blocked';
    case 'rejeitada':
      return 'rejected';
    case 'denegada':
      return 'denied';
    case 'cancelada':
      return 'cancelled';
    default:
      return 'attention';
  }
}

export function reissuableDocument(document: Pick<FiscalDocument, 'status' | 'contingency'>): boolean {
  if (document.status === 'rejeitada') return !document.contingency;
  return document.status === 'cancelada' || document.status === 'inutilizada';
}

export function currentDocument(emission: EmissionWithDocuments | undefined): DocumentWithEvents | null {
  if (!emission) return null;
  return [...emission.documents].filter((document) => document.status !== 'substituida').sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null;
}

export function latestEmission<T extends FiscalEmission>(emissions: T[]): T | undefined {
  return [...emissions].sort((a, b) => b.attempt - a.attempt)[0];
}

export function fiscalSummary(emissions: EmissionWithDocuments[], sale: { status: string } = { status: 'completed' }): FiscalSummary {
  const ordered = [...emissions].sort((a, b) => b.attempt - a.attempt);
  const latest = ordered[0];
  const documents = ordered.flatMap((emission) => [...emission.documents].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()));
  if (!latest) {
    return { situation: 'none', label: FISCAL_SITUATION_LABELS.none, message: null, attempt: null, model: null, current: null, documents: [], canReissue: false };
  }
  const current = currentDocument(latest);
  let situation = documentSituation(latest, current);
  let message = latest.state === 'accepted' ? (current?.reason ?? null) : latest.error;
  const pendingEvent = current ? eventInProgress(current) : null;
  const lastCancel = current ? sortedEvents(current).find((event) => event.kind === 'cancelamento') : undefined;
  const stillValid = current && (current.status === 'autorizada' || (current.contingency && NOT_YET_AUTHORIZED.has(current.status)));
  if (pendingEvent?.kind === 'cancelamento') {
    situation = 'cancelling';
    message = pendingEvent.status === 'bloqueado' ? 'O pedido de cancelamento está parado no emissor.' : 'Pedido de cancelamento enviado; aguardando a SEFAZ.';
  } else if (sale.status === 'cancelled' && stillValid) {
    situation = 'divergent';
    message = lastCancel?.result
      ? `A venda foi cancelada, mas a nota continua válida: ${lastCancel.result}`
      : 'A venda foi cancelada, mas a nota continua válida. Fale com o contador sobre a devolução.';
  }
  const reissuable =
    latest.state === 'invalid' ||
    (latest.state === 'accepted' && current !== null && reissuableDocument(current));
  return {
    situation,
    label: FISCAL_SITUATION_LABELS[situation],
    message,
    attempt: latest.attempt,
    model: latest.model,
    current: current ? documentView(current) : null,
    documents: documents.map(documentView),
    canReissue: sale.status === 'completed' && reissuable,
  };
}
