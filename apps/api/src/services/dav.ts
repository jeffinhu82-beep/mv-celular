import {
  DAV_AGING_WARNING_DAYS,
  DAV_QUOTE_TITLE,
  DAV_SERVICE_ORDER_TITLE,
  davAgeDays,
  davAgeState,
  davNumber,
  davOverdue,
  type DavChangeKind,
  type DavHoldCode,
} from '@loja/shared';
import type { Db, Tx } from '../db.ts';
import type { DavItem, OsItemKind, Product } from '../generated/prisma/client.ts';
import { fiscalRuntime, loadFiscalConfig, motorFor } from '../fiscal/emission.ts';
import type { Ctx } from '../http/router.ts';
import { nextValue } from '../lib/counter.ts';
import { AppError } from '../lib/errors.ts';

const DAY_MS = 86_400_000;
const AGING_LISTED = 50;

export interface DavPricedItem {
  productId: string | null;
  name: string;
  qty: number;
  unitPriceCents: number;
  discountCents: number;
  totalCents: number;
  kind?: OsItemKind | null;
}

export interface DavCart {
  grossCents: number;
  totalDiscountCents: number;
  totalCents: number;
}

export type DavOrigin = { saleId: string } | { serviceOrderId: string };

interface DavDraft {
  customerId: string | null;
  items: DavPricedItem[];
  products: Map<string, Product>;
  cart: DavCart;
  now: Date;
}

interface ChangeDraft {
  kind: DavChangeKind;
  code: string | null;
  description: string;
  qty: number;
  unit: string | null;
  unitPriceCents: number;
}

export interface ServiceOrderLine {
  productId: string | null;
  kind: OsItemKind | null;
  name: string;
  qty: number;
  unitPriceCents: number;
}

export const DAV_PAID_HOLD_REASON =
  'A operação recebeu pagamento, e o DAV não pode ser baixado depois disso (Ato DIAT 54/2026, Anexo II, Req. V, § 1º, III, d). Ele fica em aberto e fora da NFC-e automática até a SEF/SC ou o contador decidir (Pergunta 22).';

export async function davEnabled(ctx: Pick<Ctx, 'deps'>, tx: Tx): Promise<boolean> {
  if (!ctx.deps.config.fiscal?.paf) return false;
  const config = await loadFiscalConfig(tx);
  return Boolean(config && motorFor(fiscalRuntime(ctx.deps), config));
}

export function davLocked(dav: { number: string; status: string }): AppError {
  const state = dav.status === 'invoiced' ? 'já tem nota emitida' : 'foi baixado';
  return new AppError(409, `O DAV ${dav.number} ${state} e não pode mais ser alterado nem emitido de novo (Ato DIAT 54/2026, Anexo II, Req. V, § 1º, III).`, 'DAV_LOCKED');
}

async function customerSnapshot(tx: Tx, customerId: string | null) {
  if (!customerId) return { customerName: null, customerDocument: null };
  const customer = await tx.customer.findUnique({ where: { id: customerId }, select: { name: true, cpf: true } });
  return { customerName: customer?.name ?? null, customerDocument: customer?.cpf ?? null };
}

function values(item: DavPricedItem) {
  return {
    qty: item.qty,
    unitPriceCents: item.unitPriceCents,
    grossCents: item.qty * item.unitPriceCents,
    discountCents: item.discountCents,
    netCents: item.totalCents,
  };
}

function itemKind(item: DavPricedItem, product: Product | undefined): OsItemKind | null {
  if (item.kind) return item.kind;
  if (!product) return null;
  return product.type === 'service' ? 'service' : 'part';
}

function itemData(item: DavPricedItem, product: Product | undefined, position: number, now: Date) {
  return {
    position,
    productId: product?.id ?? null,
    kind: itemKind(item, product),
    code: product ? String(product.code) : null,
    description: item.name,
    unit: product?.unit ?? null,
    icmsCst: product?.icmsCst ?? null,
    icmsRateBps: product?.icmsRateBps ?? null,
    ibsCbsCst: product?.ibsCbsCst ?? null,
    ibsCbsClass: product?.ibsCbsClass ?? null,
    ibsStateRateBps: product?.ibsStateRateBps ?? null,
    ibsCityRateBps: product?.ibsCityRateBps ?? null,
    addedAt: now,
    ...values(item),
  };
}

export async function issueDav(tx: Tx, draft: DavDraft & { origin: DavOrigin; title: string; createdById: string }): Promise<string> {
  const number = davNumber(await nextValue(tx, 'dav'));
  await tx.dav.create({
    data: {
      number,
      title: draft.title,
      ...draft.origin,
      issuedAt: draft.now,
      ...(await customerSnapshot(tx, draft.customerId)),
      subtotalCents: draft.cart.grossCents,
      discountCents: draft.cart.totalDiscountCents,
      totalCents: draft.cart.totalCents,
      createdById: draft.createdById,
      items: { create: draft.items.map((item, index) => itemData(item, item.productId ? draft.products.get(item.productId) : undefined, index + 1, draft.now)) },
    },
  });
  return number;
}

export async function issueQuoteDav(tx: Tx, draft: DavDraft & { saleId: string; createdById: string }): Promise<string> {
  const { saleId, ...rest } = draft;
  return issueDav(tx, { ...rest, origin: { saleId }, title: DAV_QUOTE_TITLE });
}

function sameLine(row: DavItem, item: DavPricedItem, product: Product | undefined): boolean {
  const kind = itemKind(item, product);
  if (row.kind && kind && row.kind !== kind) return false;
  return item.productId ? row.productId === item.productId : row.productId === null && row.description === item.name;
}

function changeOf(kind: DavChangeKind, row: Pick<DavItem, 'code' | 'description' | 'qty' | 'unit' | 'unitPriceCents'>): ChangeDraft {
  return { kind, code: row.code, description: row.description, qty: row.qty, unit: row.unit, unitPriceCents: row.unitPriceCents };
}

type DavWithItems = NonNullable<Awaited<ReturnType<typeof findDav>>>;

async function findDav(tx: Tx, origin: DavOrigin) {
  return tx.dav.findUnique({ where: 'saleId' in origin ? { saleId: origin.saleId } : { serviceOrderId: origin.serviceOrderId }, include: { items: { orderBy: { position: 'asc' } } } });
}

async function reviseDav(tx: Tx, dav: DavWithItems, draft: DavDraft, extra: { saleId?: string; holdCode?: null; holdReason?: null; heldAt?: null } = {}): Promise<{ number: string; changes: number }> {
  if (dav.status !== 'open') throw davLocked(dav);
  const pending = dav.items.filter((row) => !row.cancelled);
  let lastPosition = dav.items.reduce((max, row) => Math.max(max, row.position), 0);
  const changes: ChangeDraft[] = [];
  for (const item of draft.items) {
    const product = item.productId ? draft.products.get(item.productId) : undefined;
    const index = pending.findIndex((row) => sameLine(row, item, product));
    if (index < 0) {
      lastPosition += 1;
      const created = itemData(item, product, lastPosition, draft.now);
      await tx.davItem.create({ data: { ...created, davId: dav.id } });
      changes.push(changeOf('I', created));
      continue;
    }
    const [row] = pending.splice(index, 1);
    const next = values(item);
    if (row!.qty === next.qty && row!.unitPriceCents === next.unitPriceCents && row!.discountCents === next.discountCents) continue;
    changes.push(changeOf('A', row!));
    await tx.davItem.update({ where: { id: row!.id }, data: next });
  }
  for (const row of pending) {
    changes.push(changeOf('E', row));
    await tx.davItem.update({ where: { id: row.id }, data: { cancelled: true } });
  }
  if (changes.length > 0) await tx.davChange.createMany({ data: changes.map((change) => ({ ...change, davId: dav.id, at: draft.now })) });
  await tx.dav.update({
    where: { id: dav.id },
    data: {
      ...extra,
      ...(await customerSnapshot(tx, draft.customerId)),
      subtotalCents: draft.cart.grossCents,
      discountCents: draft.cart.totalDiscountCents,
      totalCents: draft.cart.totalCents,
    },
  });
  return { number: dav.number, changes: changes.length };
}

export async function reviseDavAtSale(tx: Tx, draft: DavDraft & { saleId: string }): Promise<{ number: string; changes: number } | null> {
  const dav = await findDav(tx, { saleId: draft.saleId });
  return dav ? reviseDav(tx, dav, draft) : null;
}

export function serviceOrderDavDraft(lines: ServiceOrderLine[], discountCents: number, products: Map<string, Product>, customerId: string, now: Date): DavDraft {
  const items = lines.map((line) => ({ ...line, discountCents: 0, totalCents: line.qty * line.unitPriceCents }));
  const grossCents = items.reduce((sum, item) => sum + item.totalCents, 0);
  const totalDiscountCents = Math.min(Math.max(discountCents, 0), grossCents);
  return { customerId, items, products, cart: { grossCents, totalDiscountCents, totalCents: grossCents - totalDiscountCents }, now };
}

export async function serviceOrderProducts(tx: Tx, lines: ServiceOrderLine[], known: Map<string, Product> = new Map()): Promise<Map<string, Product>> {
  const missing = [...new Set(lines.map((line) => line.productId).filter((id): id is string => Boolean(id) && !known.has(id!)))];
  if (missing.length === 0) return known;
  const rows = await tx.product.findMany({ where: { id: { in: missing } } });
  return new Map([...known, ...rows.map((row) => [row.id, row] as const)]);
}

export interface ServiceOrderDavSync {
  serviceOrderId: string;
  customerId: string;
  hadItems: boolean;
  enabled: boolean;
  lines: ServiceOrderLine[];
  discountCents: number;
  products: Map<string, Product>;
  now: Date;
  userId: string | null;
}

export async function syncServiceOrderDav(tx: Tx, input: ServiceOrderDavSync): Promise<{ number: string; issued: boolean; changes: number } | null> {
  const draft = serviceOrderDavDraft(input.lines, input.discountCents, input.products, input.customerId, input.now);
  const dav = await findDav(tx, { serviceOrderId: input.serviceOrderId });
  if (dav) return { ...(await reviseDav(tx, dav, draft)), issued: false };
  if (!input.enabled || input.hadItems || input.lines.length === 0 || !input.userId) return null;
  const number = await issueDav(tx, { ...draft, origin: { serviceOrderId: input.serviceOrderId }, title: DAV_SERVICE_ORDER_TITLE, createdById: input.userId });
  return { number, issued: true, changes: 0 };
}

export async function attachServiceOrderDav(tx: Tx, input: { serviceOrderId: string; saleId: string; customerId: string; lines: ServiceOrderLine[]; discountCents: number; products: Map<string, Product>; now: Date }) {
  const dav = await findDav(tx, { serviceOrderId: input.serviceOrderId });
  if (!dav || dav.status !== 'open') return null;
  const draft = serviceOrderDavDraft(input.lines, input.discountCents, input.products, input.customerId, input.now);
  return reviseDav(tx, dav, draft, { saleId: input.saleId, holdCode: null, holdReason: null, heldAt: null });
}

export async function assertServiceOrderDavOpen(tx: Tx, serviceOrderId: string): Promise<void> {
  const dav = await tx.dav.findUnique({ where: { serviceOrderId }, select: { number: true, status: true } });
  if (dav && dav.status !== 'open') throw davLocked(dav);
}

export async function closeDav(tx: Tx, input: { saleId: string; reason: string; userId: string; now: Date }): Promise<string | null> {
  const dav = await tx.dav.findUnique({ where: { saleId: input.saleId }, select: { id: true, number: true, status: true } });
  if (!dav || dav.status !== 'open') return null;
  await tx.dav.update({ where: { id: dav.id }, data: { status: 'closed', closedReason: input.reason, closedAt: input.now, closedById: input.userId } });
  return dav.number;
}

export type DavSettleOutcome = { number: string; outcome: 'closed' | 'held' } | null;

export async function settleDav(tx: Tx, origin: DavOrigin, input: { paid: boolean; reason: string; userId: string | null; now: Date }): Promise<DavSettleOutcome> {
  const where = 'saleId' in origin ? { saleId: origin.saleId } : { serviceOrderId: origin.serviceOrderId };
  const dav = await tx.dav.findUnique({ where, select: { id: true, number: true, status: true } });
  if (!dav || dav.status !== 'open') return null;
  if (input.paid) {
    await holdDav(tx, dav.id, 'paid_operation', DAV_PAID_HOLD_REASON, input.now);
    return { number: dav.number, outcome: 'held' };
  }
  await tx.dav.update({ where: { id: dav.id }, data: { status: 'closed', closedReason: input.reason, closedAt: input.now, closedById: input.userId } });
  return { number: dav.number, outcome: 'closed' };
}

export async function holdDav(tx: Tx | Db, davId: string, code: DavHoldCode, reason: string, now: Date): Promise<boolean> {
  const dav = await tx.dav.findUnique({ where: { id: davId }, select: { status: true, holdCode: true, holdReason: true } });
  if (!dav || dav.status !== 'open' || (dav.holdCode === code && dav.holdReason === reason)) return false;
  await tx.dav.update({ where: { id: davId }, data: { holdCode: code, holdReason: reason, heldAt: now } });
  return true;
}

export function davAgeFields(dav: { issuedAt: Date; status: string }, now: Date) {
  const ageDays = davAgeDays(dav.issuedAt, now);
  return { ageDays, ageState: dav.status === 'open' ? davAgeState(ageDays) : ('ok' as const) };
}

const agingSelect = {
  id: true,
  number: true,
  title: true,
  issuedAt: true,
  totalCents: true,
  saleId: true,
  serviceOrderId: true,
  customerName: true,
  holdCode: true,
  holdReason: true,
  heldAt: true,
} as const;

export async function agingDavs(db: Db | Tx, now: Date) {
  const rows = await db.dav.findMany({
    where: { status: 'open', issuedAt: { lt: new Date(now.getTime() - (DAV_AGING_WARNING_DAYS - 1) * DAY_MS) } },
    orderBy: { number: 'asc' },
    select: agingSelect,
  });
  const aged = rows.map((row) => ({ ...row, ageDays: davAgeDays(row.issuedAt, now) }));
  const overdue = aged.filter((row) => davOverdue(row.ageDays));
  const warning = aged.filter((row) => !davOverdue(row.ageDays) && row.ageDays >= DAV_AGING_WARNING_DAYS);
  return {
    overdue: { total: overdue.length, items: overdue.slice(0, AGING_LISTED) },
    warning: { total: warning.length, items: warning.slice(0, AGING_LISTED) },
    held: { total: overdue.filter((row) => row.holdCode).length },
  };
}

export async function overdueDavs(db: Db, now: Date) {
  return (await agingDavs(db, now)).overdue;
}
