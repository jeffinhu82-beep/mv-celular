import { apportionCents, davReference, FISCAL_PAYMENT_FORMS, isCnpjDocument, type FiscalModel, type FiscalRecipientInput, type PaymentMethod } from '@loja/shared';

export const NFCE_CONSUMER_REQUIRED_CENTS = 1_000_000;
export const NFCE_MAX_CENTS = 20_000_000;

export interface FiscalItemSource {
  productId: string | null;
  name: string;
  qty: number;
  unitPriceCents: number;
  discountCents: number;
  totalCents: number;
}

export interface FiscalProductSource {
  id: string;
  type: string;
  code: number;
  name: string;
  gtin: string | null;
  ncm: string | null;
  cest: string | null;
  cfop: string | null;
  unit: string | null;
  goodsOrigin: number | null;
  csosn: string | null;
}

export interface FiscalPaymentSource {
  method: PaymentMethod;
  coveredCents: number;
  surchargeCents: number;
  changeCents: number;
}

interface NoteBase {
  saleNumber: string;
  davNumber?: string | null;
  items: FiscalItemSource[];
  products: Map<string, FiscalProductSource>;
  cartDiscountCents: number;
  totalCents: number;
  remainingCents: number;
  payments: FiscalPaymentSource[];
  pisCofinsCst: string;
  noPayment?: boolean;
  complement?: string | null;
}

export interface NfceSource extends NoteBase {
  consumerCpf: string | null;
}

export interface MotorAddress {
  logradouro: string;
  numero: string;
  complemento?: string;
  bairro: string;
  codigoMunicipio: string;
  municipio: string;
  uf: string;
  cep: string;
}

export type MotorRecipient = Record<string, unknown> & { endereco?: MotorAddress };

export interface NoteSource extends NoteBase {
  model: FiscalModel;
  destinatario: MotorRecipient | null;
  finalConsumer: boolean;
  issuerUf: string | null;
}

export type NfceBuild = { ok: true; nota: Record<string, unknown> } | { ok: false; errors: string[] };

export type ParsedRecipient = Omit<FiscalRecipientInput, 'finalConsumer'> & { finalConsumer: boolean; stateRegistration: string | null; email: string | null };

export function recipientToMotor(recipient: ParsedRecipient): MotorRecipient {
  const { complemento, ...address } = recipient.address as MotorAddress & { complemento?: string | null };
  return {
    ...(isCnpjDocument(recipient.document) ? { cnpj: recipient.document } : { cpf: recipient.document }),
    nome: recipient.name,
    indicadorIE: recipient.stateRegistrationIndicator,
    ...(recipient.stateRegistration ? { inscricaoEstadual: recipient.stateRegistration } : {}),
    ...(recipient.email ? { email: recipient.email } : {}),
    endereco: { ...address, ...(complemento ? { complemento } : {}) },
  };
}

export function fiscalText(value: string, max: number): string {
  const cleaned = value
    .normalize('NFC')
    .replace(/[<>&"'‘’“”]/g, ' ')
    .replace(/[^\x20-\x7e -ÿ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, max).trim();
}

function missingFields(product: FiscalProductSource): string[] {
  const missing: string[] = [];
  if (!product.ncm) missing.push('NCM');
  if (!product.cfop) missing.push('CFOP');
  if (!product.unit) missing.push('unidade');
  if (product.goodsOrigin === null) missing.push('origem');
  if (!product.csosn) missing.push('CSOSN');
  return missing;
}

export function buildNfce(source: NfceSource): NfceBuild {
  const { consumerCpf, ...rest } = source;
  return buildFiscalNote({ ...rest, model: 65, destinatario: consumerCpf ? { cpf: consumerCpf } : null, finalConsumer: true, issuerUf: null });
}

export function buildFiscalNote(source: NoteSource): NfceBuild {
  const errors: string[] = [];
  const nfce = source.model === 65;
  const label = nfce ? 'NFC-e' : 'NF-e';
  if (source.remainingCents > 0) {
    errors.push(`Venda com saldo a receber ainda não sai com ${label}. A forma de registrar o valor em aberto na nota depende de decisão do contador.`);
  }
  if (source.payments.some((payment) => payment.surchargeCents > 0)) {
    errors.push(`Venda com acréscimo de cartão repassado ao cliente ainda não sai com ${label}. Como lançar o acréscimo na nota depende de decisão do contador.`);
  }
  if (source.totalCents <= 0) errors.push(`Venda sem valor não sai com ${label}.`);
  if (nfce) {
    if (source.totalCents >= NFCE_MAX_CENTS) errors.push('Acima de R$ 200.000,00 a venda precisa de NF-e, não de NFC-e.');
    if (source.totalCents >= NFCE_CONSUMER_REQUIRED_CENTS && !source.destinatario) {
      errors.push('A partir de R$ 10.000,00 a NFC-e precisa do CPF do consumidor.');
    }
    if (source.destinatario && 'cnpj' in source.destinatario) errors.push('Comprador com CNPJ recebe NF-e (modelo 55), não NFC-e.');
  } else {
    const address = source.destinatario?.endereco;
    if (!source.destinatario || !address) {
      errors.push('A NF-e precisa do destinatário com endereço completo.');
    } else if (source.issuerUf && address.uf !== source.issuerUf) {
      errors.push('Venda para outro estado ainda não sai pelo sistema: o CFOP interestadual e o DIFAL dependem de decisão do contador.');
    }
  }

  for (const item of source.items) {
    const product = item.productId ? source.products.get(item.productId) : undefined;
    if (!product) {
      errors.push(`${item.name}: item avulso não sai na ${label}. Cadastre o produto com os dados fiscais.`);
      continue;
    }
    if (product.type !== 'product') {
      errors.push(`${product.name}: serviço não sai na ${label}, que é só de mercadorias. Serviço vai em NFS-e, que ainda não está ligada.`);
      continue;
    }
    const missing = missingFields(product);
    if (missing.length > 0) errors.push(`${product.name}: falta ${missing.join(', ')} no cadastro do produto.`);
  }

  const shares = errors.length === 0 ? apportionCents(source.cartDiscountCents, source.items.map((item) => item.totalCents)) : [];
  const itens = errors.length === 0
    ? source.items.map((item, index) => {
        const product = source.products.get(item.productId!)!;
        const grossCents = item.qty * item.unitPriceCents;
        const discountCents = item.discountCents + shares[index]!;
        if (discountCents >= grossCents) errors.push(`${product.name}: o desconto não pode zerar o item na nota.`);
        return {
          codigo: String(product.code),
          descricao: fiscalText(product.name, 120) || 'MERCADORIA',
          ...(product.gtin ? { gtin: product.gtin } : {}),
          ncm: product.ncm,
          ...(product.cest ? { cest: product.cest } : {}),
          cfop: product.cfop,
          unidade: product.unit,
          quantidade: String(item.qty),
          valorUnitarioCentavos: item.unitPriceCents,
          ...(discountCents > 0 ? { descontoCentavos: discountCents } : {}),
          icms: { origem: product.goodsOrigin, csosn: product.csosn },
          pis: { cst: source.pisCofinsCst },
          cofins: { cst: source.pisCofinsCst },
        };
      })
    : [];

  if (source.noPayment && source.payments.length > 0) errors.push('Nota sem pagamento não pode levar os pagamentos da venda.');
  const changeCents = source.payments.reduce((sum, payment) => sum + payment.changeCents, 0);
  const pagamentos = source.noPayment
    ? [{ forma: 'sem_pagamento', valorCentavos: 0 }]
    : source.payments.map((payment) => ({
        forma: FISCAL_PAYMENT_FORMS[payment.method],
        valorCentavos: payment.coveredCents + payment.changeCents,
      }));
  if (errors.length === 0) {
    const itemsNet = itens.reduce((sum, item) => sum + Number(item.quantidade) * item.valorUnitarioCentavos - (item.descontoCentavos ?? 0), 0);
    const paid = source.noPayment ? source.totalCents : pagamentos.reduce((sum, payment) => sum + payment.valorCentavos, 0) - changeCents;
    if (itemsNet !== source.totalCents || paid !== source.totalCents) {
      errors.push(`Os valores da nota não fecham com a venda (itens ${itemsNet}, pagamentos ${paid}, venda ${source.totalCents} centavos).`);
    }
    if (pagamentos.length === 0) errors.push(`Venda sem pagamento não sai com ${label}.`);
  }
  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    nota: {
      naturezaOperacao: 'VENDA',
      finalidade: 'normal',
      consumidorFinal: nfce ? true : source.finalConsumer,
      presenca: 'presencial',
      ...(source.destinatario ? { destinatario: source.destinatario } : {}),
      itens,
      pagamentos,
      ...(changeCents > 0 ? { trocoCentavos: changeCents } : {}),
      informacoesComplementares: fiscalText(
        [source.davNumber ? `Venda ${source.saleNumber} ${davReference(source.davNumber)}` : `Venda ${source.saleNumber}`, source.complement].filter(Boolean).join('. '),
        5000,
      ),
    },
  };
}
