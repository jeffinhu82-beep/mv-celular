import { dayKey, STORE_TIME_ZONE } from './period.ts';

export const PAF_ARCHITECTURES = ['local', 'interno', 'corporativo', 'nuvem'] as const;
export type PafArchitecture = (typeof PAF_ARCHITECTURES)[number];
export const PAF_ARCHITECTURE_LABELS: Record<PafArchitecture, string> = {
  local: 'Local',
  interno: 'Interno',
  corporativo: 'Corporativo',
  nuvem: 'Nuvem',
};

export const PAF_ROUNDING_INDICATOR = 'A';

export const PAF_PRODUCTION_INDICATORS = ['P', 'T'] as const;
export type PafProductionIndicator = (typeof PAF_PRODUCTION_INDICATORS)[number];
export const PAF_PRODUCTION_LABELS: Record<PafProductionIndicator, string> = {
  P: 'Produção própria',
  T: 'Produzida por terceiros',
};

export const PAF_STOCK_SCOPES = ['total', 'partial'] as const;
export type PafStockScope = (typeof PAF_STOCK_SCOPES)[number];

export const PAF_P2_LENGTH = 176;
export const PAF_E2_LENGTH = 151;
export const PAF_CODE_DIGITS = 14;
export const PAF_RATE_MAX_BPS = 9999;

export class PafLayoutError extends Error {}

export function pafAscii(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function pafText(value: string | null | undefined, size: number): string {
  return pafAscii(value ?? '').slice(0, size).padEnd(size, ' ');
}

export function pafNumber(value: number, size: number, label: string): string {
  if (!Number.isSafeInteger(value) || value < 0) throw new PafLayoutError(`${label}: ${value} não é um inteiro sem sinal`);
  const digits = String(value);
  if (digits.length > size) throw new PafLayoutError(`${label}: ${value} não cabe em ${size} posições`);
  return digits.padStart(size, '0');
}

export function pafDigits(value: string | null | undefined, size: number, label: string): string {
  const digits = (value ?? '').replace(/\D/g, '');
  if (digits.length > size) throw new PafLayoutError(`${label}: ${value} não cabe em ${size} posições`);
  return digits.padEnd(size, ' ');
}

export function pafDate(isoDate: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) throw new PafLayoutError(`data inválida: ${isoDate}`);
  return isoDate.replaceAll('-', '');
}

export interface PafProductSource {
  code: number;
  name: string;
  cest: string | null;
  ncm: string | null;
  unit: string | null;
  priceCents: number;
  ippt: string | null;
  icmsCst: string | null;
  icmsRateBps: number | null;
  ibsCbsCst: string | null;
  ibsCbsClass: string | null;
  ibsStateRateBps: number | null;
  ibsCityRateBps: number | null;
}

export function pafProductGaps(product: PafProductSource): string[] {
  const gaps: string[] = [];
  if (!product.ncm || !/^\d{8}$/.test(product.ncm)) gaps.push('NCM');
  if (product.cest && !/^\d{7}$/.test(product.cest)) gaps.push('CEST');
  if (!product.unit?.trim()) gaps.push('unidade');
  if (!product.ippt || !(PAF_PRODUCTION_INDICATORS as readonly string[]).includes(product.ippt)) gaps.push('produção própria ou de terceiros (IPPT)');
  if (!product.icmsCst || !/^\d{2}$/.test(product.icmsCst)) gaps.push('CST do ICMS');
  if (!isRate(product.icmsRateBps)) gaps.push('alíquota do ICMS');
  if (!product.ibsCbsCst || !/^\d{3}$/.test(product.ibsCbsCst)) gaps.push('CST do IBS/CBS');
  if (!product.ibsCbsClass || !/^\d{6}$/.test(product.ibsCbsClass)) gaps.push('classificação tributária (cClassTrib)');
  if (!isRate(product.ibsStateRateBps)) gaps.push('alíquota do IBS estadual');
  if (!isRate(product.ibsCityRateBps)) gaps.push('alíquota do IBS municipal');
  if (!Number.isSafeInteger(product.priceCents) || product.priceCents < 0) gaps.push('preço');
  return gaps;
}

function isRate(value: number | null): value is number {
  return value !== null && Number.isSafeInteger(value) && value >= 0 && value <= PAF_RATE_MAX_BPS;
}

export function pafP2(product: PafProductSource): string {
  const gaps = pafProductGaps(product);
  if (gaps.length > 0) throw new PafLayoutError(`produto ${product.code} sem ${gaps.join(', ')}`);
  const line = [
    'P2',
    pafText(pafNumber(product.code, PAF_CODE_DIGITS, 'código').replace(/^0+(?=\d)/, ''), PAF_CODE_DIGITS),
    pafDigits(product.cest, 7, 'CEST'),
    pafDigits(product.ncm, 8, 'NCM'),
    pafText(product.name, 100),
    pafText(product.unit, 6),
    PAF_ROUNDING_INDICATOR,
    product.ippt!,
    pafNumber(Number(product.icmsCst), 2, 'CST do ICMS'),
    pafNumber(product.icmsRateBps!, 4, 'alíquota do ICMS'),
    pafNumber(Number(product.ibsCbsCst), 3, 'CST do IBS/CBS'),
    pafNumber(Number(product.ibsCbsClass), 6, 'cClassTrib'),
    pafNumber(product.ibsStateRateBps!, 4, 'alíquota do IBS estadual'),
    pafNumber(product.ibsCityRateBps!, 4, 'alíquota do IBS municipal'),
    pafNumber(product.priceCents, 14, 'valor de referência'),
  ].join('');
  if (line.length !== PAF_P2_LENGTH) throw new PafLayoutError(`P2 com ${line.length} posições`);
  return line;
}

export interface PafStockSource {
  code: number;
  name: string;
  unit: string | null;
  quantity: number;
  requestedOn: string;
  stockOn: string;
}

export function pafE2(stock: PafStockSource): string {
  if (!Number.isSafeInteger(stock.quantity)) throw new PafLayoutError(`estoque do produto ${stock.code} não é inteiro`);
  const line = [
    'E2',
    pafText(String(stock.code), PAF_CODE_DIGITS),
    pafText(stock.name, 100),
    pafText(stock.unit, 6),
    stock.quantity < 0 ? '-' : '+',
    pafNumber(Math.abs(stock.quantity) * 1000, 12, 'quantidade em estoque'),
    pafDate(stock.requestedOn),
    pafDate(stock.stockOn),
  ].join('');
  if (line.length !== PAF_E2_LENGTH) throw new PafLayoutError(`E2 com ${line.length} posições`);
  return line;
}

export const DAV_STATUSES = ['open', 'closed', 'invoiced'] as const;
export type DavStatus = (typeof DAV_STATUSES)[number];
export const DAV_STATUS_LABELS: Record<DavStatus, string> = {
  open: 'Em aberto',
  closed: 'Baixado',
  invoiced: 'Com nota',
};
export const DAV_STATUS_CODES: Record<DavStatus, string> = { open: 'A', closed: 'B', invoiced: 'E' };
export const DAV_FILE_FILTERS = ['all', ...DAV_STATUSES] as const;
export type DavFileFilter = (typeof DAV_FILE_FILTERS)[number];
export const DAV_NUMBER_DIGITS = 10;
export const DAV_OVERDUE_DAYS = 180;
export const DAV_AGING_WARNING_DAYS = 150;
export const DAV_QUOTE_TITLE = 'ORÇAMENTO';
export const DAV_SERVICE_ORDER_TITLE = 'ORDEM DE SERVIÇO';
export const DAV_ITEM_KINDS = ['part', 'service', 'labor'] as const;
export type DavItemKind = (typeof DAV_ITEM_KINDS)[number];
export const DAV_ITEM_KIND_LABELS: Record<DavItemKind, string> = { part: 'Mercadoria', service: 'Serviço', labor: 'Mão de obra' };
export const DAV_HOLD_CODES = ['paid_operation', 'device_in_store', 'service_items', 'pending_balance', 'fiscal_data'] as const;
export type DavHoldCode = (typeof DAV_HOLD_CODES)[number];
export const DAV_HOLD_LABELS: Record<DavHoldCode, string> = {
  paid_operation: 'Baixa vedada: a operação recebeu pagamento',
  device_in_store: 'OS sem entrega: não houve venda',
  service_items: 'Tem serviço ou mão de obra',
  pending_balance: 'Venda com saldo a receber',
  fiscal_data: 'Falta dado fiscal no produto',
};
export type DavAgeState = 'ok' | 'warning' | 'overdue';

export function davAgeDays(issuedAt: Date, now: Date, timeZone = STORE_TIME_ZONE): number {
  const [from, to] = [dayKey(issuedAt, timeZone), dayKey(now, timeZone)].map((key) => {
    const [year, month, day] = key.split('-').map(Number) as [number, number, number];
    return Date.UTC(year, month - 1, day);
  }) as [number, number];
  return Math.round((to - from) / 86_400_000);
}

export function davOverdue(ageDays: number): boolean {
  return ageDays > DAV_OVERDUE_DAYS;
}

export function davAgeState(ageDays: number): DavAgeState {
  if (davOverdue(ageDays)) return 'overdue';
  return ageDays >= DAV_AGING_WARNING_DAYS ? 'warning' : 'ok';
}

export function davItemIsGoods(kind: DavItemKind | null): boolean {
  return kind === null || kind === 'part';
}
export const DAV_DISCLAIMER = 'NÃO É DOCUMENTO FISCAL - NÃO É VÁLIDO COMO RECIBO E COMO GARANTIA DE MERCADORIA - NÃO COMPROVA PAGAMENTO';
export const DAV_CHANGE_KINDS = ['A', 'E', 'I'] as const;
export type DavChangeKind = (typeof DAV_CHANGE_KINDS)[number];

export const PAF_D1_LENGTH = 94;
export const PAF_D3_LENGTH = 62;
export const PAF_D4_LENGTH = 170;
export const PAF_D5_LENGTH = 225;
export const PAF_D6_LENGTH = 177;

export function davNumber(sequence: number): string {
  if (sequence < 1) throw new PafLayoutError(`número do DAV: ${sequence} fora da faixa`);
  return pafNumber(sequence, DAV_NUMBER_DIGITS, 'número do DAV');
}

export function davReference(number: string): string {
  return `#DAV ${number}`;
}

export interface PafCompanySource {
  cnpj: string;
  stateRegistration: string | null;
  cityRegistration: string | null;
  name: string;
}

export function pafDocument(value: string | null | undefined, label: string): string {
  const raw = (value ?? '').replace(/[^0-9A-Za-z]/g, '').toUpperCase();
  if (raw === '') return '0'.repeat(14);
  if (/^\d{1,14}$/.test(raw)) return raw.padStart(14, '0');
  if (/^[0-9A-Z]{12}\d{2}$/.test(raw)) return raw;
  throw new PafLayoutError(`${label}: ${value} não é CPF nem CNPJ`);
}

function companyLine(kind: 'D1' | 'D2', company: PafCompanySource): string {
  const line = [
    kind,
    pafDocument(company.cnpj, 'CNPJ'),
    pafText(company.stateRegistration?.replace(/\D/g, ''), 14),
    pafText(company.cityRegistration?.replace(/\D/g, ''), 14),
    pafText(company.name.toUpperCase(), 50),
  ].join('');
  if (line.length !== PAF_D1_LENGTH) throw new PafLayoutError(`${kind} com ${line.length} posições`);
  return line;
}

export function pafD1(store: PafCompanySource): string {
  return companyLine('D1', store);
}

export function pafD2(developer: PafCompanySource): string {
  return companyLine('D2', developer);
}

export function pafD3(program: { name: string; version: string }): string {
  const line = ['D3', pafText(program.name.toUpperCase(), 50), pafText(program.version, 10)].join('');
  if (line.length !== PAF_D3_LENGTH) throw new PafLayoutError(`D3 com ${line.length} posições`);
  return line;
}

export interface PafDavSource {
  number: string;
  issuedOn: string;
  title: string;
  subtotalCents: number;
  discountCents: number;
  totalCents: number;
  customerName: string | null;
  customerDocument: string | null;
  status: DavStatus;
}

export function pafD4(dav: PafDavSource): string {
  const line = [
    'D4',
    pafText(dav.number, 13),
    pafDate(dav.issuedOn),
    pafText(dav.title.toUpperCase(), 30),
    '0'.repeat(20),
    pafNumber(dav.subtotalCents, 14, 'subtotal do DAV'),
    pafNumber(dav.discountCents, 14, 'desconto do DAV'),
    pafNumber(dav.totalCents, 14, 'total do DAV'),
    pafText(dav.customerName, 40),
    pafDocument(dav.customerDocument, 'CPF ou CNPJ do adquirente'),
    DAV_STATUS_CODES[dav.status],
  ].join('');
  if (line.length !== PAF_D4_LENGTH) throw new PafLayoutError(`D4 com ${line.length} posições`);
  return line;
}

export interface PafDavItemSource {
  davNumber: string;
  addedOn: string;
  position: number;
  code: string | null;
  description: string;
  qty: number;
  unit: string | null;
  grossCents: number;
  discountCents: number;
  netCents: number;
  icmsCst: string | null;
  icmsRateBps: number | null;
  ibsCbsCst: string | null;
  ibsCbsClass: string | null;
  ibsStateRateBps: number | null;
  ibsCityRateBps: number | null;
  cancelled: boolean;
}

function optionalCode(value: string | null, size: number, label: string): string {
  return value && /^\d+$/.test(value) ? pafNumber(Number(value), size, label) : '0'.repeat(size);
}

function optionalRate(value: number | null, label: string): string {
  return value === null ? '0000' : pafNumber(value, 4, label);
}

export function pafD5(item: PafDavItemSource): string {
  const finalUnitCents = item.qty > 0 ? Math.floor((item.netCents * 2 + item.qty) / (item.qty * 2)) : 0;
  const line = [
    'D5',
    pafText(item.davNumber, 13),
    pafDate(item.addedOn),
    pafNumber(item.position, 3, 'número do item'),
    pafText(item.code, 14),
    pafText(item.description, 100),
    pafNumber(item.qty, 14, 'quantidade'),
    pafText(item.unit, 3),
    pafNumber(item.grossCents, 14, 'subtotal do item'),
    pafNumber(item.discountCents, 14, 'desconto do item'),
    pafNumber(finalUnitCents, 14, 'valor unitário'),
    optionalCode(item.icmsCst, 2, 'CST do ICMS'),
    optionalRate(item.icmsRateBps, 'alíquota do ICMS'),
    optionalCode(item.ibsCbsCst, 3, 'CST do IBS/CBS'),
    optionalCode(item.ibsCbsClass, 6, 'cClassTrib'),
    optionalRate(item.ibsStateRateBps, 'alíquota do IBS estadual'),
    optionalRate(item.ibsCityRateBps, 'alíquota do IBS municipal'),
    item.cancelled ? 'S' : 'N',
    '0',
    '2',
  ].join('');
  if (line.length !== PAF_D5_LENGTH) throw new PafLayoutError(`D5 com ${line.length} posições`);
  return line;
}

export interface PafDavChangeSource {
  davNumber: string;
  changedOn: string;
  changedAt: string;
  code: string | null;
  description: string;
  qty: number;
  unit: string | null;
  unitPriceCents: number;
  kind: DavChangeKind;
}

export function pafD6(change: PafDavChangeSource): string {
  if (!/^\d{6}$/.test(change.changedAt)) throw new PafLayoutError(`hora inválida: ${change.changedAt}`);
  const line = [
    'D6',
    pafText(change.davNumber, 13),
    pafDate(change.changedOn),
    change.changedAt,
    pafText(change.code, 14),
    pafText(change.description, 100),
    pafNumber(change.qty, 14, 'quantidade'),
    pafText(change.unit, 3),
    pafNumber(change.unitPriceCents, 14, 'valor unitário'),
    '0',
    '2',
    change.kind,
  ].join('');
  if (line.length !== PAF_D6_LENGTH) throw new PafLayoutError(`D6 com ${line.length} posições`);
  return line;
}
