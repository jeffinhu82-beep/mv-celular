import {
  fiscalModelFor,
  quoteCreateSchema,
  receivePaymentsSchema,
  saleCancelSchema,
  saleCreateSchema,
  SALE_ORIGINS,
  SALE_STATUSES,
  PAYMENT_METHODS,
  type SaleOrigin,
  type SaleStatus,
  type PaymentMethod,
} from '@loja/shared';
import type { Prisma } from '../generated/prisma/client.ts';
import type { Db, Tx } from '../db.ts';
import { failpoint } from '../deps.ts';
import { audit } from '../lib/audit.ts';
import { nextNumber } from '../lib/counter.ts';
import { conflict, fieldError, notFound, unprocessable } from '../lib/errors.ts';
import { pageParams, parse, requireUuid } from '../http/parse.ts';
import type { Ctx, Router } from '../http/router.ts';
import { recordPayments, requireOpenSession, reversePayments } from '../services/cash.ts';
import {
  approvePricing,
  assertStock,
  checkoutOrThrow,
  getSaleDetail,
  lockProducts,
  lockSale,
  priceItems,
  remainingMessage,
  userNames,
} from '../services/sales.ts';
import { getStoreSettings, loadFeeConfig } from '../services/settings.ts';
import { closeDav, davEnabled, davLocked, issueQuoteDav, reviseDavAtSale, settleDav } from '../services/dav.ts';
import { closeOrderOfCancelledSale } from '../services/service-orders.ts';
import { periodFromQuery, receivables } from '../services/summary.ts';
import { applyStockChange } from '../services/stock.ts';
import {
  auditEventData,
  eventText,
  planSaleCancel,
  recordEventRequest,
  refreshDocumentAndEvents,
  requestMotorEvent,
  withdrawEmission,
  type EventRequestResult,
} from '../fiscal/actions.ts';
import { dispatchEmission, fiscalIssuing, fiscalRuntime, loadFiscalConfig, motorFor, recordEmissionIntent } from '../fiscal/emission.ts';
import { MotorUnreachable } from '../fiscal/motor.ts';
import { buildFiscalNote, recipientToMotor } from '../fiscal/payload.ts';
import { AppError } from '../lib/errors.ts';

const VIEW_SALES = ['sale.create', 'sale.view_all'] as const;
type QuoteListStatus = 'open' | 'expired' | 'converted' | 'cancelled';
const DAY_MS = 86400000;

function ownScope(ctx: Ctx): Prisma.SaleWhereInput {
  return ctx.can('sale.view_all') ? {} : { sellerId: ctx.user.id };
}

export async function assertSaleVisible(ctx: Ctx, id: string) {
  const sale = await ctx.deps.db.sale.findFirst({ where: { id, ...ownScope(ctx) }, select: { id: true } });
  if (!sale) throw notFound('Venda não encontrada.');
}

async function assertCustomer(ctx: Ctx, customerId: string | null) {
  if (!customerId) return;
  const customer = await ctx.deps.db.customer.findUnique({ where: { id: customerId }, select: { anonymizedAt: true } });
  if (!customer || customer.anonymizedAt) throw fieldError('customerId', 'Cliente não encontrado.');
}

async function createSale(ctx: Ctx) {
  const input = parse(saleCreateSchema, ctx.body);
  const config = await loadFeeConfig(ctx.deps.db);
  const now = ctx.deps.clock.now();
  const result = await ctx.deps.db.$transaction(async (tx) => {
    if (input.requestId) {
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${input.requestId}, 0))`;
      const existing = await tx.sale.findUnique({ where: { requestId: input.requestId }, select: { id: true } });
      if (existing) return { saleId: existing.id, emissionId: null, replay: true };
    }
    const fiscalConfig = await loadFiscalConfig(tx);
    const issuing = fiscalIssuing(fiscalConfig);
    const session = await requireOpenSession(tx);
    const quote = input.quoteId ? await lockSale(tx, input.quoteId) : null;
    if (quote && quote.status !== 'quote') throw conflict('Este orçamento já foi convertido ou cancelado.');
    if (quote?.quoteValidUntil && quote.quoteValidUntil < now) throw conflict('Este orçamento venceu. Faça um novo orçamento com os preços de hoje.');
    const customerId = input.customerId ?? quote?.customerId ?? null;
    await assertCustomer(ctx, customerId);
    const products = await lockProducts(tx, input.items.map((item) => item.productId));
    const pricing = priceItems(input.items, products, input.discount);
    const approval = await approvePricing(ctx, pricing);
    await assertStock(tx, pricing.items, products);
    const dav = quote ? await reviseDavAtSale(tx, { saleId: quote.id, customerId, items: pricing.items, products, cart: pricing.cart, now }) : null;
    const checkout = checkoutOrThrow(pricing.cart.totalCents, input.payments, config);
    let approvedById = approval.approvedById;
    if (checkout.remainingCents > 0) {
      if (!input.allowPending) throw unprocessable(remainingMessage(checkout.remainingCents), 'PAYMENT_INCOMPLETE');
      if (!customerId) throw fieldError('customerId', 'Escolha o cliente para deixar saldo a receber.');
      const approver = await ctx.approve('sale.allow_pending', 'Deixar saldo a receber precisa de autorização.');
      approvedById = approver?.id ?? approvedById;
    }
    const number = await nextNumber(tx, 'sale');
    let nota: Record<string, unknown> | null = null;
    const recipient = input.fiscalRecipient ?? null;
    const model = recipient ? fiscalModelFor(recipient.document, recipient.stateRegistrationIndicator) : 65;
    const consumer = model === 65 && recipient ? { cpf: recipient.document, nome: recipient.name } : input.consumerCpf ? { cpf: input.consumerCpf } : null;
    if (issuing) {
      if (input.fiscalRecipient && input.consumerCpf) throw unprocessable('Informe o CPF na nota ou o destinatário da NF-e, não os dois.', 'FISCAL_INVALID');
      if (model === 55 && fiscalConfig.nfeSeries === null) throw unprocessable('A série da NF-e não está configurada. Peça para quem cuida das configurações fiscais.', 'FISCAL_INVALID');
      const issuer = (fiscalConfig.issuer ?? {}) as { uf?: string };
      const built = buildFiscalNote({
        model,
        saleNumber: number,
        davNumber: dav?.number ?? null,
        items: pricing.items,
        products,
        cartDiscountCents: pricing.cart.totalDiscountCents,
        totalCents: pricing.cart.totalCents,
        remainingCents: checkout.remainingCents,
        payments: checkout.lines,
        destinatario: model === 55 ? recipientToMotor(recipient!) : consumer,
        finalConsumer: model === 55 ? recipient!.finalConsumer : true,
        issuerUf: issuer.uf ?? null,
        pisCofinsCst: fiscalConfig.pisCofinsCst ?? '',
      });
      if (!built.ok) throw unprocessable(built.errors[0]!, 'FISCAL_INVALID', { errors: built.errors });
      nota = built.nota;
    }
    const status = checkout.remainingCents > 0 ? 'pending' : 'completed';
    const data = {
      number,
      status,
      origin: 'counter',
      customerId,
      sellerId: quote?.sellerId ?? ctx.user.id,
      subtotalCents: pricing.cart.grossCents,
      discountCents: pricing.cart.discountCents,
      discountMode: input.discount && input.discount.value > 0 ? input.discount.mode : null,
      discountValue: input.discount && input.discount.value > 0 ? input.discount.value : null,
      totalCents: pricing.cart.totalCents,
      paidCents: checkout.coveredCents,
      costCents: pricing.cart.costCents,
      notes: input.notes ?? quote?.notes ?? null,
      completedAt: now,
      approvedById,
      requestId: input.requestId ?? null,
    } satisfies Prisma.SaleUncheckedCreateInput;
    let sale;
    if (quote) {
      await tx.saleItem.deleteMany({ where: { saleId: quote.id } });
      sale = await tx.sale.update({ where: { id: quote.id }, data });
    } else {
      sale = await tx.sale.create({ data });
    }
    await tx.saleItem.createMany({ data: pricing.items.map((item) => ({ ...item, saleId: sale.id })) });
    for (const item of pricing.items) {
      if (!item.productId || !item.tracksStock) continue;
      await applyStockChange(tx, {
        productId: item.productId,
        qty: -item.qty,
        type: 'sale',
        userId: ctx.user.id,
        refType: 'Sale',
        refId: sale.id,
        refNumber: number,
        requireAvailable: true,
      });
    }
    failpoint(ctx.deps, 'sale.after_stock');
    await recordPayments(tx, {
      session,
      lines: checkout.lines,
      saleId: sale.id,
      userId: ctx.user.id,
      approvedById,
      now,
      ref: { type: 'Sale', id: sale.id, number },
      description: `Venda ${number}`,
    });
    failpoint(ctx.deps, 'sale.after_payments');
    await audit(tx, {
      userId: ctx.user.id,
      approvedById,
      action: quote ? 'quote.converted' : 'sale.completed',
      entity: 'Sale',
      entityId: sale.id,
      after: { number, quoteNumber: quote?.quoteNumber ?? null, ...(dav ? { dav: dav.number, davChanges: dav.changes } : {}), status, totalCents: sale.totalCents, paidCents: sale.paidCents },
      ip: ctx.ip,
    });
    if (approval.overLimit) {
      await audit(tx, {
        userId: ctx.user.id,
        approvedById,
        action: 'sale.discount_over_limit',
        entity: 'Sale',
        entityId: sale.id,
        after: { number, discountCents: pricing.cart.discountCents, effectiveDiscountBps: pricing.cart.effectiveDiscountBps, limitBps: ctx.user.discountLimitBps },
        ip: ctx.ip,
      });
    }
    if (pricing.overrides.length > 0) {
      await audit(tx, {
        userId: ctx.user.id,
        approvedById,
        action: 'sale.price_override',
        entity: 'Sale',
        entityId: sale.id,
        after: { number, items: pricing.overrides },
        ip: ctx.ip,
      });
    }
    const emissionId = issuing && nota ? await recordEmissionIntent(tx, fiscalConfig, { saleId: sale.id, model, nota, createdById: ctx.user.id, at: now }) : null;
    return { saleId: sale.id, emissionId, replay: false };
  });
  if (result.replay) {
    await assertSaleVisible(ctx, result.saleId);
    return getSaleDetail(ctx.deps.db, result.saleId);
  }
  if (result.emissionId) await dispatchAfterCommit(ctx, result.emissionId);
  return getSaleDetail(ctx.deps.db, result.saleId);
}

async function dispatchAfterCommit(ctx: Ctx, emissionId: string) {
  try {
    await dispatchEmission(fiscalRuntime(ctx.deps), emissionId);
  } catch (error) {
    ctx.req.log.error({ err: error, emissionId }, 'envio fiscal após a venda falhou; a varredura tenta de novo');
  }
}

async function createQuote(ctx: Ctx) {
  const input = parse(quoteCreateSchema, ctx.body);
  const settings = await getStoreSettings(ctx.deps.db);
  const now = ctx.deps.clock.now();
  await assertCustomer(ctx, input.customerId);
  const quoteId = await ctx.deps.db.$transaction(async (tx) => {
    const ids = [...new Set(input.items.map((item) => item.productId).filter((id): id is string => Boolean(id)))];
    const rows = await tx.product.findMany({ where: { id: { in: ids } } });
    const pricing = priceItems(input.items, new Map(rows.map((row) => [row.id, row])), input.discount);
    const approval = await approvePricing(ctx, pricing);
    const quoteNumber = await nextNumber(tx, 'quote');
    const validityDays = input.validityDays ?? settings.quoteValidityDays;
    const quote = await tx.sale.create({
      data: {
        quoteNumber,
        status: 'quote',
        origin: 'counter',
        customerId: input.customerId,
        sellerId: ctx.user.id,
        subtotalCents: pricing.cart.grossCents,
        discountCents: pricing.cart.discountCents,
        discountMode: input.discount && input.discount.value > 0 ? input.discount.mode : null,
        discountValue: input.discount && input.discount.value > 0 ? input.discount.value : null,
        totalCents: pricing.cart.totalCents,
        costCents: pricing.cart.costCents,
        notes: input.notes,
        quoteCreatedAt: now,
        quoteValidUntil: new Date(now.getTime() + validityDays * DAY_MS),
        approvedById: approval.approvedById,
      },
    });
    await tx.saleItem.createMany({ data: pricing.items.map((item) => ({ ...item, saleId: quote.id })) });
    const dav = (await davEnabled(ctx, tx))
      ? await issueQuoteDav(tx, { saleId: quote.id, customerId: input.customerId, items: pricing.items, products: new Map(rows.map((row) => [row.id, row])), cart: pricing.cart, now, createdById: ctx.user.id })
      : null;
    await audit(tx, {
      userId: ctx.user.id,
      approvedById: approval.approvedById,
      action: 'quote.created',
      entity: 'Sale',
      entityId: quote.id,
      after: { quoteNumber, ...(dav ? { dav } : {}), totalCents: quote.totalCents, validityDays },
      ip: ctx.ip,
    });
    if (approval.overLimit) {
      await audit(tx, {
        userId: ctx.user.id,
        approvedById: approval.approvedById,
        action: 'sale.discount_over_limit',
        entity: 'Sale',
        entityId: quote.id,
        after: { quoteNumber, discountCents: pricing.cart.discountCents, effectiveDiscountBps: pricing.cart.effectiveDiscountBps },
        ip: ctx.ip,
      });
    }
    return quote.id;
  });
  return getSaleDetail(ctx.deps.db, quoteId);
}

async function requestFiscalCancel(ctx: Ctx, saleId: string, reason: string, acceptDivergence: boolean) {
  const plan = await planSaleCancel(ctx.deps.db, saleId);
  if (plan.kind === 'blocked') throw new AppError(409, plan.message, plan.code);
  if (plan.kind !== 'motor_cancel') return { plan, request: null };
  const sale = await ctx.deps.db.sale.findUnique({ where: { id: saleId }, select: { status: true, number: true } });
  if (!sale) throw notFound('Venda não encontrada.');
  if (sale.status === 'cancelled') throw conflict('Esta venda já foi cancelada.');
  const config = await loadFiscalConfig(ctx.deps.db);
  const motor = config ? motorFor(fiscalRuntime(ctx.deps), config) : null;
  if (!motor) throw new AppError(503, 'A venda tem nota autorizada e o emissor fiscal não está disponível agora. Tente de novo em instantes.', 'FISCAL_UNAVAILABLE');
  const text = eventText(`Cancelamento da venda ${sale.number ?? ''}: ${reason}`);
  let result: EventRequestResult;
  try {
    result = await requestMotorEvent(motor, plan.document.motorId, 'cancelamento', text);
  } catch (error) {
    if (error instanceof MotorUnreachable) throw new AppError(503, 'O emissor fiscal não respondeu ao pedido de cancelamento da nota. Nada foi cancelado; tente de novo.', 'FISCAL_UNAVAILABLE');
    throw error;
  }
  if (result.outcome === 'refused' && result.code === 'nota_cancelada') {
    await refreshDocumentAndEvents(fiscalRuntime(ctx.deps), motor, plan.document);
    return { plan: { kind: 'none' as const }, request: null };
  }
  if (result.outcome === 'refused' && !acceptDivergence) {
    throw new AppError(409, `A nota não pode ser cancelada: ${result.message}. A venda não foi cancelada.`, 'FISCAL_CANCEL_REFUSED', { fiscalCode: result.code });
  }
  if (result.outcome === 'refused') await ctx.approve('fiscal.manage', 'Cancelar a venda e deixar a nota válida precisa de autorização.');
  return { plan, request: { document: plan.document, text, result } };
}

async function assertQuoteDavOpen(db: Db | Tx, saleId: string) {
  const dav = await db.dav.findUnique({ where: { saleId }, select: { number: true, status: true, sale: { select: { status: true } } } });
  if (dav?.sale?.status === 'quote' && dav.status === 'invoiced') throw davLocked(dav);
}

async function cancelSale(ctx: Ctx) {
  const id = requireUuid(ctx.params.id);
  const input = parse(saleCancelSchema, ctx.body);
  await assertQuoteDavOpen(ctx.deps.db, id);
  const fiscal = await requestFiscalCancel(ctx, id, input.reason, input.acceptFiscalDivergence === true);
  const now = ctx.deps.clock.now();
  await ctx.deps.db.$transaction(async (tx) => {
    const sale = await lockSale(tx, id);
    if (sale.status === 'cancelled') throw conflict('Esta venda já foi cancelada.');
    if (sale.status === 'quote') await assertQuoteDavOpen(tx, id);
    if (fiscal.plan.kind === 'withdraw' && !(await withdrawEmission(tx, fiscal.plan.emissionId, now))) {
      throw new AppError(409, 'A nota desta venda começou a ser enviada agora. Espere a resposta e tente cancelar de novo.', 'FISCAL_IN_FLIGHT');
    }
    if (fiscal.request) {
      const event = await recordEventRequest(tx, {
        documentId: fiscal.request.document.id,
        kind: 'cancelamento',
        text: fiscal.request.text,
        requestedById: ctx.user.id,
        result: fiscal.request.result,
        now,
      });
      await audit(tx, {
        userId: ctx.user.id,
        approvedById: ctx.approver?.id ?? null,
        action: fiscal.request.result.outcome === 'accepted' ? 'fiscal.cancel_requested' : 'fiscal.cancel_refused',
        entity: 'Sale',
        entityId: id,
        after: auditEventData(fiscal.request.document, { event: event.status, reason: event.result, withSale: true }),
        ip: ctx.ip,
      });
    }
    const label = sale.number ?? sale.quoteNumber ?? '';
    const paid = sale.status !== 'quote' && (await tx.payment.count({ where: { OR: [{ saleId: sale.id }, ...(sale.serviceOrderId ? [{ serviceOrderId: sale.serviceOrderId }] : [])] } })) > 0;
    let reversed = { amountCents: 0, feeCents: 0 };
    if (sale.status !== 'quote') {
      const session = await requireOpenSession(tx);
      for (const item of sale.items) {
        if (!item.productId || !item.tracksStock) continue;
        await applyStockChange(tx, {
          productId: item.productId,
          qty: item.qty,
          type: 'reversal',
          userId: ctx.user.id,
          unitCostCents: item.unitCostCents,
          reason: input.reason,
          refType: 'Sale',
          refId: sale.id,
          refNumber: label,
        });
      }
      failpoint(ctx.deps, 'cancel.after_stock');
      const payments = await tx.payment.findMany({ where: { saleId: sale.id, reversedAt: null } });
      reversed = await reversePayments(tx, {
        session,
        payments,
        userId: ctx.user.id,
        approvedById: ctx.approver?.id ?? null,
        now,
        ref: { type: 'Sale', id: sale.id, number: label },
        description: `Estorno da venda ${label}`,
      });
      failpoint(ctx.deps, 'cancel.after_reversal');
    }
    await tx.sale.update({
      where: { id },
      data: { status: 'cancelled', cancelReason: input.reason, cancelledAt: now, cancelledById: ctx.user.id },
    });
    const dav =
      sale.status === 'quote'
        ? await closeDav(tx, { saleId: id, reason: input.reason, userId: ctx.user.id, now })
        : ((await settleDav(tx, { saleId: id }, { paid, reason: `Venda ${label} cancelada: ${input.reason}`, userId: ctx.user.id, now }))?.number ?? null);
    if (sale.origin === 'os' && sale.serviceOrderId) {
      await closeOrderOfCancelledSale(tx, sale.serviceOrderId, { userId: ctx.user.id, now, saleNumber: sale.number, reason: input.reason });
    }
    await audit(tx, {
      userId: ctx.user.id,
      approvedById: ctx.approver?.id ?? null,
      action: sale.status === 'quote' ? 'quote.cancelled' : 'sale.cancelled',
      entity: 'Sale',
      entityId: id,
      before: { status: sale.status },
      after: { status: 'cancelled', reason: input.reason, ...(dav ? { dav } : {}), reversedCents: reversed.amountCents, reversedFeeCents: reversed.feeCents },
      ip: ctx.ip,
    });
  });
  return getSaleDetail(ctx.deps.db, id);
}

async function receiveBalance(ctx: Ctx) {
  const id = requireUuid(ctx.params.id);
  const input = parse(receivePaymentsSchema, ctx.body);
  const config = await loadFeeConfig(ctx.deps.db);
  const now = ctx.deps.clock.now();
  await ctx.deps.db.$transaction(async (tx) => {
    const session = await requireOpenSession(tx);
    const sale = await lockSale(tx, id);
    if (sale.status !== 'pending') throw conflict('Esta venda não tem saldo a receber.');
    const balance = sale.totalCents - sale.paidCents;
    const checkout = checkoutOrThrow(balance, input.payments, config);
    const paidCents = sale.paidCents + checkout.coveredCents;
    const status = paidCents >= sale.totalCents ? 'completed' : 'pending';
    await recordPayments(tx, {
      session,
      lines: checkout.lines,
      saleId: sale.id,
      serviceOrderId: sale.serviceOrderId,
      userId: ctx.user.id,
      now,
      ref: { type: 'Sale', id: sale.id, number: sale.number },
      description: `Saldo da venda ${sale.number ?? ''}`.trim(),
    });
    failpoint(ctx.deps, 'receive.after_payments');
    await tx.sale.update({ where: { id }, data: { paidCents, status } });
    await audit(tx, {
      userId: ctx.user.id,
      action: 'sale.payment_received',
      entity: 'Sale',
      entityId: id,
      before: { paidCents: sale.paidCents, status: sale.status },
      after: { paidCents, status, receivedCents: checkout.coveredCents },
      ip: ctx.ip,
    });
  });
  return getSaleDetail(ctx.deps.db, id);
}

function listWhere(ctx: Ctx) {
  const query = ctx.query;
  const where: Prisma.SaleWhereInput = { status: { not: 'quote' }, number: { not: null }, ...ownScope(ctx) };
  const period = query.period || query.from || query.to ? periodFromQuery(query, ctx.deps.clock.now(), 'range') : null;
  if (period) where.completedAt = { gte: period.range.start, lt: period.range.end };
  if (query.status && (SALE_STATUSES as readonly string[]).includes(query.status) && query.status !== 'quote') {
    where.status = query.status as SaleStatus;
  }
  if (query.origin && (SALE_ORIGINS as readonly string[]).includes(query.origin)) where.origin = query.origin as SaleOrigin;
  if (query.sellerId && ctx.can('sale.view_all')) where.sellerId = query.sellerId;
  if (query.method && (PAYMENT_METHODS as readonly string[]).includes(query.method)) {
    where.payments = { some: { method: query.method as PaymentMethod } };
  }
  const term = query.q?.trim();
  if (term) {
    where.OR = [
      { number: { contains: term, mode: 'insensitive' } },
      { customer: { name: { contains: term, mode: 'insensitive' } } },
    ];
  }
  return { where, period: period && { kind: period.kind, start: period.range.start, end: period.range.end } };
}

const LIST_INCLUDE = {
  customer: { select: { id: true, name: true } },
  payments: { select: { method: true, installments: true, reversedAt: true } },
  serviceOrder: { select: { id: true, number: true } },
} satisfies Prisma.SaleInclude;

type ListSale = Prisma.SaleGetPayload<{ include: typeof LIST_INCLUDE }>;

function listRow(row: ListSale, names: Map<string, string>) {
  return {
    id: row.id,
    number: row.number,
    status: row.status,
    origin: row.origin,
    customer: row.customer,
    serviceOrder: row.serviceOrder,
    sellerName: names.get(row.sellerId) ?? '',
    totalCents: row.totalCents,
    paidCents: row.paidCents,
    balanceCents: row.status === 'pending' ? row.totalCents - row.paidCents : 0,
    methods: [...new Set(row.payments.map((payment) => payment.method))],
    completedAt: row.completedAt,
    cancelledAt: row.cancelledAt,
  };
}

export function saleRoutes(r: Router) {
  r.get('/api/sales', [...VIEW_SALES], async (ctx) => {
    const { skip, take } = pageParams(ctx.query, 50);
    const { where } = listWhere(ctx);
    const [rows, total, totals] = await Promise.all([
      ctx.deps.db.sale.findMany({ where, orderBy: { completedAt: 'desc' }, skip, take, include: LIST_INCLUDE }),
      ctx.deps.db.sale.count({ where }),
      ctx.deps.db.sale.aggregate({ where: { AND: [where, { status: { in: ['completed', 'pending'] } }] }, _sum: { totalCents: true }, _count: true }),
    ]);
    const names = await userNames(ctx.deps.db, rows.map((row) => row.sellerId));
    return {
      total,
      totalCents: totals._sum.totalCents ?? 0,
      validCount: totals._count,
      items: rows.map((row) => listRow(row, names)),
    };
  });

  r.get('/api/sales/export', [...VIEW_SALES], async (ctx) => {
    const { where, period } = listWhere(ctx);
    const rows = await ctx.deps.db.sale.findMany({
      where,
      orderBy: { completedAt: 'desc' },
      include: { ...LIST_INCLUDE, items: { select: { name: true, qty: true }, orderBy: { position: 'asc' } } },
    });
    const names = await userNames(ctx.deps.db, rows.map((row) => row.sellerId));
    return {
      period,
      items: rows.map((row) => ({ ...listRow(row, names), discountCents: row.discountCents, items: row.items })),
    };
  });

  r.get('/api/sales/:id', [...VIEW_SALES], async (ctx) => {
    const id = requireUuid(ctx.params.id);
    await assertSaleVisible(ctx, id);
    return getSaleDetail(ctx.deps.db, id);
  });

  r.post('/api/sales', 'sale.create', createSale);
  r.post('/api/sales/:id/payments', 'sale.create', receiveBalance);
  r.get('/api/receivables', 'sale.create', (ctx) => receivables(ctx.deps.db, 500));
  r.post('/api/sales/:id/cancel', 'sale.cancel', cancelSale, { approvable: true });

  r.get('/api/quotes', [...VIEW_SALES], async (ctx) => {
    const { skip, take } = pageParams(ctx.query, 50);
    const now = ctx.deps.clock.now();
    const where: Prisma.SaleWhereInput = { quoteNumber: { not: null }, ...ownScope(ctx) };
    const filter = ctx.query.status as QuoteListStatus | undefined;
    if (filter === 'open') Object.assign(where, { status: 'quote', quoteValidUntil: { gte: now } });
    else if (filter === 'expired') Object.assign(where, { status: 'quote', quoteValidUntil: { lt: now } });
    else if (filter === 'converted') Object.assign(where, { number: { not: null } });
    else if (filter === 'cancelled') Object.assign(where, { status: 'cancelled', number: null });
    const term = ctx.query.q?.trim();
    if (term) {
      where.OR = [
        { quoteNumber: { contains: term, mode: 'insensitive' } },
        { number: { contains: term, mode: 'insensitive' } },
        { customer: { name: { contains: term, mode: 'insensitive' } } },
      ];
    }
    const [rows, total] = await Promise.all([
      ctx.deps.db.sale.findMany({
        where,
        orderBy: { quoteCreatedAt: 'desc' },
        skip,
        take,
        include: { customer: { select: { id: true, name: true, phoneE164: true } }, _count: { select: { items: true } } },
      }),
      ctx.deps.db.sale.count({ where }),
    ]);
    const names = await userNames(ctx.deps.db, rows.map((row) => row.sellerId));
    return {
      total,
      items: rows.map((row) => {
        const expired = row.status === 'quote' && Boolean(row.quoteValidUntil && row.quoteValidUntil < now);
        const status: QuoteListStatus = row.number ? 'converted' : row.status === 'cancelled' ? 'cancelled' : expired ? 'expired' : 'open';
        return {
          id: row.id,
          quoteNumber: row.quoteNumber,
          status,
          saleNumber: row.number,
          customer: row.customer,
          sellerName: names.get(row.sellerId) ?? '',
          totalCents: row.totalCents,
          itemsCount: row._count.items,
          quoteCreatedAt: row.quoteCreatedAt,
          quoteValidUntil: row.quoteValidUntil,
          expired,
        };
      }),
    };
  });

  r.post('/api/quotes', 'sale.create', createQuote);
}
