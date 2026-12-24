import { dayKey, STORE_TIME_ZONE } from './period.ts';

export const GOODS_ORIGIN_LABELS: Record<number, string> = {
  0: 'Nacional',
  1: 'Estrangeira, importação direta',
  2: 'Estrangeira, comprada no Brasil',
  3: 'Nacional, mais de 40% e até 70% importado',
  4: 'Nacional, processo produtivo básico',
  5: 'Nacional, até 40% importado',
  6: 'Estrangeira, importação direta, sem similar nacional',
  7: 'Estrangeira, comprada no Brasil, sem similar nacional',
  8: 'Nacional, mais de 70% importado',
};

export const GOODS_ORIGIN_CODES = Object.keys(GOODS_ORIGIN_LABELS).map(Number);

export const CSOSN_LABELS: Record<string, string> = {
  '101': 'Tributada com permissão de crédito',
  '102': 'Tributada sem permissão de crédito',
  '103': 'Isenção para faixa de receita bruta',
  '201': 'Com crédito e com ICMS por substituição tributária',
  '202': 'Sem crédito e com ICMS por substituição tributária',
  '203': 'Isenção para faixa de receita e com ICMS por substituição tributária',
  '300': 'Imune',
  '400': 'Não tributada',
  '500': 'ICMS cobrado antes por substituição tributária ou antecipação',
  '900': 'Outros',
};

export const CSOSN_CODES = Object.keys(CSOSN_LABELS);

export function isValidGtin(value: string | null | undefined): boolean {
  if (!value || !/^(\d{8}|\d{12,14})$/.test(value)) return false;
  const digits = [...value].map(Number);
  const checkDigit = digits.pop();
  const sum = digits.reverse().reduce((total, digit, index) => total + digit * (index % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === checkDigit;
}

export const FISCAL_ENVIRONMENTS = ['homologacao', 'producao'] as const;
export type FiscalEnvironment = (typeof FISCAL_ENVIRONMENTS)[number];
export const FISCAL_ENVIRONMENT_LABELS: Record<FiscalEnvironment, string> = {
  homologacao: 'Homologação (sem valor fiscal)',
  producao: 'Produção',
};

export const FISCAL_REGIMES = ['simples_nacional', 'mei'] as const;
export type FiscalRegime = (typeof FISCAL_REGIMES)[number];
export const FISCAL_REGIME_LABELS: Record<FiscalRegime, string> = {
  simples_nacional: 'Simples Nacional',
  mei: 'MEI',
};

export const FISCAL_MODELS = [55, 65] as const;
export type FiscalModel = (typeof FISCAL_MODELS)[number];
export const FISCAL_MODEL_LABELS: Record<FiscalModel, string> = { 55: 'NF-e', 65: 'NFC-e' };

export const FISCAL_EMISSION_STATES = ['pending', 'accepted', 'invalid', 'parked', 'withdrawn'] as const;
export type FiscalEmissionState = (typeof FISCAL_EMISSION_STATES)[number];

export const FISCAL_DOCUMENT_STATUSES = [
  'enfileirada',
  'bloqueada',
  'substituida',
  'autorizada',
  'denegada',
  'rejeitada',
  'duplicada',
  'cancelada',
  'inutilizada',
] as const;
export type FiscalDocumentStatus = (typeof FISCAL_DOCUMENT_STATUSES)[number];
export const FISCAL_OPEN_STATUSES: readonly string[] = ['enfileirada', 'bloqueada'];

export const FISCAL_SITUATIONS = [
  'none',
  'sending',
  'contingency',
  'authorized',
  'blocked',
  'rejected',
  'refused',
  'denied',
  'cancelled',
  'paused',
  'attention',
  'withdrawn',
  'divergent',
  'cancelling',
] as const;
export type FiscalSituation = (typeof FISCAL_SITUATIONS)[number];
export const FISCAL_SITUATION_LABELS: Record<FiscalSituation, string> = {
  none: 'Sem nota',
  sending: 'Nota em envio',
  contingency: 'Nota em contingência',
  authorized: 'Nota autorizada',
  blocked: 'Nota parada',
  rejected: 'Nota rejeitada',
  refused: 'Nota recusada antes do envio',
  denied: 'Nota denegada',
  cancelled: 'Nota cancelada',
  paused: 'Emissão pausada',
  attention: 'Nota precisa de atenção',
  withdrawn: 'Nota não enviada',
  divergent: 'Venda cancelada, nota ainda válida',
  cancelling: 'Cancelamento da nota em andamento',
};

export const NFCE_CANCEL_WINDOW_MINUTES = 30;

export const FISCAL_VOID_DEADLINE_DAY = 10;
export type VoidDeadlineState = 'open' | 'due' | 'overdue';
export interface VoidDeadline {
  day: string;
  state: VoidDeadlineState;
}

function issueMonth(accessKey: string): { year: number; month: number } | null {
  const match = /^\d{2}(\d{2})(\d{2})\d{38}$/.exec(accessKey);
  if (!match) return null;
  const month = Number(match[2]);
  if (month < 1 || month > 12) return null;
  return { year: 2000 + Number(match[1]), month };
}

export function voidDeadlineDay(accessKey: string): string | null {
  const issued = issueMonth(accessKey);
  if (!issued) return null;
  const year = issued.month === 12 ? issued.year + 1 : issued.year;
  const month = issued.month === 12 ? 1 : issued.month + 1;
  return `${year}-${String(month).padStart(2, '0')}-${String(FISCAL_VOID_DEADLINE_DAY).padStart(2, '0')}`;
}

export function voidDeadline(accessKey: string, now: Date, timeZone = STORE_TIME_ZONE): VoidDeadline | null {
  const day = voidDeadlineDay(accessKey);
  if (!day) return null;
  const today = dayKey(now, timeZone);
  if (today > day) return { day, state: 'overdue' };
  return { day, state: today >= `${day.slice(0, 8)}01` ? 'due' : 'open' };
}

export const FISCAL_EVENT_KINDS = ['cancelamento', 'inutilizacao', 'carta_correcao', 'correcao'] as const;
export type FiscalEventKind = (typeof FISCAL_EVENT_KINDS)[number];
export const FISCAL_EVENT_KIND_LABELS: Record<FiscalEventKind, string> = {
  cancelamento: 'Cancelamento',
  inutilizacao: 'Inutilização do número',
  carta_correcao: 'Carta de correção',
  correcao: 'Correção da NFC-e de contingência',
};

export const FISCAL_EVENT_STATUSES = ['pendente', 'bloqueado', 'registrado', 'rejeitado', 'recusado'] as const;
export type FiscalEventStatus = (typeof FISCAL_EVENT_STATUSES)[number];
export const FISCAL_EVENT_STATUS_LABELS: Record<FiscalEventStatus, string> = {
  pendente: 'Aguardando a SEFAZ',
  bloqueado: 'Parado no emissor',
  registrado: 'Registrado',
  rejeitado: 'Rejeitado pela SEFAZ',
  recusado: 'Recusado pelo emissor',
};

export const FISCAL_STATE_REGISTRATION_INDICATORS = ['nao_contribuinte', 'contribuinte', 'isento'] as const;
export type FiscalStateRegistrationIndicator = (typeof FISCAL_STATE_REGISTRATION_INDICATORS)[number];
export const FISCAL_STATE_REGISTRATION_LABELS: Record<FiscalStateRegistrationIndicator, string> = {
  nao_contribuinte: 'Não contribuinte do ICMS',
  contribuinte: 'Contribuinte do ICMS (tem inscrição estadual)',
  isento: 'Contribuinte isento de inscrição',
};

export function isCnpjDocument(document: string | null | undefined): boolean {
  return typeof document === 'string' && /^[0-9A-Z]{12}\d{2}$/.test(document);
}

export function fiscalModelFor(recipientDocument: string | null | undefined, stateRegistrationIndicator: FiscalStateRegistrationIndicator | null = null): FiscalModel {
  if (isCnpjDocument(recipientDocument)) return 55;
  return recipientDocument && stateRegistrationIndicator === 'contribuinte' ? 55 : 65;
}

export const FISCAL_PAYMENT_FORMS = {
  cash: 'dinheiro',
  pix: 'pix_estatico',
  debit: 'cartao_debito',
  credit: 'cartao_credito',
} as const;

export function apportionCents(totalCents: number, weights: number[]): number[] {
  if (!Number.isInteger(totalCents) || totalCents < 0) throw new Error('Rateio só de centavos inteiros e não negativos');
  if (totalCents === 0 || weights.length === 0) return weights.map(() => 0);
  if (weights.some((weight) => !Number.isInteger(weight) || weight < 0)) throw new Error('Rateio só com pesos inteiros e não negativos');
  const base = weights.reduce((sum, weight) => sum + weight, 0);
  if (base <= 0) throw new Error('Rateio sem base positiva');
  const products = weights.map((weight) => totalCents * weight);
  const shares = products.map((product) => (product - (product % base)) / base);
  let left = totalCents - shares.reduce((sum, share) => sum + share, 0);
  const order = products.map((product, index) => ({ index, rest: product % base })).sort((a, b) => b.rest - a.rest || a.index - b.index);
  for (const { index } of order) {
    if (left <= 0) break;
    shares[index]! += 1;
    left -= 1;
  }
  return shares;
}
