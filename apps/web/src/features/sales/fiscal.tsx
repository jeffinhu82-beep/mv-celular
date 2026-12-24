import {
  FISCAL_EVENT_KIND_LABELS,
  FISCAL_EVENT_STATUS_LABELS,
  FISCAL_MODEL_LABELS,
  formatDate,
  formatDateTime,
  parseDayKey,
  type FiscalEventKind,
  type FiscalEventStatus,
  type FiscalModel,
  type FiscalSituation,
} from '@loja/shared';
import { useQueryClient } from '@tanstack/react-query';
import { FileCode2, Printer, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { ConfirmDialog } from '@/components/ui/dialog.tsx';
import { Field } from '@/components/ui/field.tsx';
import { Textarea } from '@/components/ui/input.tsx';
import { Badge } from '@/components/ui/misc.tsx';
import { api, ApiError, errorMessage } from '@/lib/api.ts';
import { useAuth } from '@/lib/auth.tsx';
import type { FiscalDocumentView, FiscalEventView, FiscalSummary } from '@/lib/types.ts';
import { useToast } from '@/lib/toast.tsx';

type Tone = React.ComponentProps<typeof Badge>['tone'];

const SITUATION_TONES: Record<FiscalSituation, Tone> = {
  none: 'muted',
  sending: 'info',
  contingency: 'warning',
  authorized: 'success',
  blocked: 'warning',
  rejected: 'danger',
  refused: 'danger',
  denied: 'danger',
  cancelled: 'muted',
  paused: 'warning',
  attention: 'danger',
  withdrawn: 'muted',
  divergent: 'danger',
  cancelling: 'warning',
};

const STATUS_LABELS: Record<string, string> = {
  enfileirada: 'Na fila',
  bloqueada: 'Aguardando a SEFAZ',
  autorizada: 'Autorizada',
  rejeitada: 'Rejeitada',
  denegada: 'Denegada',
  cancelada: 'Cancelada',
  substituida: 'Substituída',
  inutilizada: 'Número inutilizado',
  duplicada: 'Duplicada',
  requer_atencao: 'Precisa de atenção',
};

export const FISCAL_WAITING: readonly FiscalSituation[] = ['sending', 'cancelling'];

type ActionKind = 'cancel' | 'void' | 'correction-letter' | 'correct' | 'reissue';

const TEXT_ACTIONS: Record<'cancel' | 'void' | 'correction-letter', { title: string; description: string; label: string; field: 'justification' | 'text'; max: number; confirm: string; done: string }> = {
  cancel: {
    title: 'Cancelar só a nota?',
    description: 'A nota é cancelada na SEFAZ e a venda continua como está. Use para emitir a nota de novo com os dados certos. Para desfazer a venda, cancele a venda.',
    label: 'Motivo do cancelamento',
    field: 'justification',
    max: 255,
    confirm: 'Pedir cancelamento',
    done: 'Pedido de cancelamento enviado',
  },
  void: {
    title: 'Inutilizar o número?',
    description: 'O número da nota rejeitada fica registrado na SEFAZ como não usado. Depois disso, emita a nota de novo.',
    label: 'Motivo da inutilização',
    field: 'justification',
    max: 255,
    confirm: 'Inutilizar número',
    done: 'Pedido de inutilização enviado',
  },
  'correction-letter': {
    title: 'Carta de correção',
    description: 'Corrige dados que não mudam valor, imposto, data, remetente ou destinatário. Cada carta nova substitui a anterior.',
    label: 'Texto da correção',
    field: 'text',
    max: 1000,
    confirm: 'Enviar carta',
    done: 'Carta de correção enviada',
  },
};

function eventLine(event: FiscalEventView): string {
  const kind = FISCAL_EVENT_KIND_LABELS[event.kind as FiscalEventKind] ?? event.kind;
  const status = FISCAL_EVENT_STATUS_LABELS[event.status as FiscalEventStatus] ?? event.status;
  const parts = [`${kind}${event.sequence && event.kind === 'carta_correcao' ? ` ${event.sequence}` : ''}: ${status}`];
  if (event.result) parts.push(event.result);
  if (event.protocol) parts.push(`protocolo ${event.protocol}`);
  parts.push(formatDateTime(event.registeredAt ?? event.createdAt));
  return parts.join(' · ');
}

function FiscalEvents({ events }: { events: FiscalEventView[] }) {
  if (events.length === 0) return null;
  return (
    <ul className="flex flex-col gap-0.5 text-xs text-muted">
      {events.map((event) => (
        <li key={event.id}>{eventLine(event)}</li>
      ))}
    </ul>
  );
}

function FiscalTextDialog({ saleId, document, kind, onClose }: { saleId: string; document: FiscalDocumentView; kind: 'cancel' | 'void' | 'correction-letter'; onClose(): void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const action = TEXT_ACTIONS[kind];
  const [text, setText] = useState('');
  const [error, setError] = useState<string | undefined>();
  const length = text.trim().length;

  const submit = async () => {
    if (length < 15) {
      setError('Escreva pelo menos 15 caracteres.');
      return;
    }
    try {
      await api.post(`/api/sales/${saleId}/fiscal/${document.id}/${kind}`, { [action.field]: text.trim() });
      toast.success(action.done, 'A resposta da SEFAZ aparece aqui em instantes.');
      onClose();
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'APPROVAL_CANCELLED') return;
      if (failure instanceof ApiError && failure.code === 'VALIDATION') setError(Object.values(failure.fieldErrors())[0]);
      else toast.error('O pedido não foi aceito', errorMessage(failure));
    } finally {
      await queryClient.invalidateQueries({ queryKey: ['sale', saleId] });
    }
  };

  return (
    <ConfirmDialog open onOpenChange={(open) => !open && onClose()} title={action.title} description={action.description} confirmLabel={action.confirm} destructive={kind !== 'correction-letter'} onConfirm={submit}>
      <Field label={action.label} required error={error} hint={`${length}/${action.max} caracteres, sem acentos especiais nem aspas.`}>
        <Textarea value={text} rows={3} maxLength={action.max} onChange={(event) => setText(event.target.value)} />
      </Field>
    </ConfirmDialog>
  );
}

function FiscalConfirmDialog({ saleId, document, kind, onClose }: { saleId: string; document: FiscalDocumentView | null; kind: 'correct' | 'reissue'; onClose(): void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const url = kind === 'reissue' ? `/api/sales/${saleId}/fiscal/reissue` : `/api/sales/${saleId}/fiscal/${document?.id}/correct`;
  const submit = async () => {
    try {
      await api.post(url, {});
      toast.success(kind === 'reissue' ? 'Nota enviada de novo' : 'Nota corrigida e reenviada');
      onClose();
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'APPROVAL_CANCELLED') return;
      toast.error('Não foi possível enviar', errorMessage(failure));
    } finally {
      await queryClient.invalidateQueries({ queryKey: ['sale', saleId] });
    }
  };
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={kind === 'reissue' ? 'Emitir a nota de novo?' : 'Corrigir e reenviar a NFC-e de contingência?'}
      description={
        kind === 'reissue'
          ? 'Uma nota nova é montada com os itens e pagamentos da venda e os dados fiscais atuais dos produtos. Corrija antes o cadastro que causou a rejeição. A venda, o estoque e o caixa não mudam.'
          : 'A nota é montada de novo com os dados fiscais atuais dos produtos e reenviada com o mesmo número e a mesma chave, como a SEFAZ exige para contingência. Corrija antes o cadastro que causou a rejeição.'
      }
      confirmLabel={kind === 'reissue' ? 'Emitir de novo' : 'Corrigir e reenviar'}
      onConfirm={submit}
    />
  );
}

function DocumentManageActions({ document, onAction }: { document: FiscalDocumentView; onAction(kind: ActionKind, document: FiscalDocumentView): void }) {
  const { actions } = document;
  if (!actions.cancel && !actions.voidNumber && !actions.correct && !actions.correctionLetter) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {actions.correct && (
        <Button size="sm" variant="secondary" onClick={() => onAction('correct', document)}>
          Corrigir e reenviar
        </Button>
      )}
      {actions.voidNumber && (
        <Button size="sm" variant="outline" onClick={() => onAction('void', document)}>
          Inutilizar número
        </Button>
      )}
      {actions.correctionLetter && (
        <Button size="sm" variant="outline" onClick={() => onAction('correction-letter', document)}>
          Carta de correção
        </Button>
      )}
      {actions.cancel && (
        <Button size="sm" variant="outline" onClick={() => onAction('cancel', document)}>
          Cancelar só a nota
        </Button>
      )}
    </div>
  );
}

export function fiscalWaiting(fiscal: FiscalSummary | undefined): boolean {
  return Boolean(fiscal && FISCAL_WAITING.includes(fiscal.situation));
}

function documentTitle(document: FiscalDocumentView): string {
  const model = FISCAL_MODEL_LABELS[document.model as FiscalModel] ?? `Modelo ${document.model}`;
  return `${model} ${document.number} série ${document.series}${document.contingency ? ' (contingência)' : ''}`;
}

function formatKey(key: string): string {
  return key.replace(/(\d{4})(?=\d)/g, '$1 ');
}

function VoidDeadlineNote({ document }: { document: FiscalDocumentView }) {
  if (!document.actions.voidUntil) return null;
  return <p className="text-xs text-muted">Número rejeitado: a SEFAZ aceita a inutilização até {formatDate(parseDayKey(document.actions.voidUntil))}.</p>;
}

function documentUrl(saleId: string, document: FiscalDocumentView, kind: 'pdf' | 'xml'): string {
  return `/api/sales/${saleId}/fiscal/${document.id}/${kind}`;
}

export function FiscalDocumentActions({ saleId, document, size = 'sm' }: { saleId: string; document: FiscalDocumentView; size?: 'sm' | 'md' }) {
  return (
    <div className="flex flex-wrap gap-2">
      {document.printable && (
        <Button size={size} onClick={() => window.open(documentUrl(saleId, document, 'pdf'), '_blank', 'noopener')}>
          <Printer /> {document.contingency && document.status !== 'autorizada' ? 'DANFCE de contingência' : 'DANFCE'}
        </Button>
      )}
      {document.hasXml && (
        <Button size={size} variant="ghost" onClick={() => window.open(documentUrl(saleId, document, 'xml'), '_blank', 'noopener')}>
          <FileCode2 /> XML
        </Button>
      )}
    </div>
  );
}

export function FiscalPanel({ saleId, fiscal, compact }: { saleId: string; fiscal: FiscalSummary; compact?: boolean }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const { can } = useAuth();
  const [refreshing, setRefreshing] = useState(false);
  const [action, setAction] = useState<{ kind: ActionKind; document: FiscalDocumentView | null } | null>(null);
  const manage = !compact && can('fiscal.manage');
  const onAction = (kind: ActionKind, document: FiscalDocumentView) => setAction({ kind, document });
  if (fiscal.situation === 'none') return null;
  const current = fiscal.current;
  const history = fiscal.documents.filter((document) => document.id !== current?.id);

  const refresh = async () => {
    setRefreshing(true);
    try {
      await api.post(`/api/sales/${saleId}/fiscal/refresh`);
      await queryClient.invalidateQueries({ queryKey: ['sale', saleId] });
    } catch (error) {
      toast.error('Não foi possível consultar o emissor', errorMessage(error));
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border p-3 text-sm" aria-live="polite">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">Nota fiscal</span>
          <Badge tone={SITUATION_TONES[fiscal.situation]}>{fiscal.label}</Badge>
          {current?.environment === 'homologacao' && <Badge tone="muted">Homologação, sem valor fiscal</Badge>}
        </div>
        <Button size="sm" variant="ghost" loading={refreshing} onClick={() => void refresh()}>
          <RefreshCw /> Atualizar situação
        </Button>
      </div>
      {fiscal.message && <p className="text-muted">{fiscal.message}</p>}
      {current && (
        <div className="flex flex-col gap-2">
          <div>
            <p>{documentTitle(current)}</p>
            {!compact && <p className="font-mono text-xs break-all text-muted">{formatKey(current.accessKey)}</p>}
            {current.protocol && !compact && (
              <p className="text-xs text-muted">
                Protocolo {current.protocol}
                {current.receivedAt ? ` em ${formatDateTime(current.receivedAt)}` : ''}
              </p>
            )}
          </div>
          {current.actions.cancelUntil && current.actions.cancel && !compact && <p className="text-xs text-muted">Cancelamento da NFC-e aceito pela SEFAZ até {formatDateTime(current.actions.cancelUntil)}.</p>}
          {!compact && <VoidDeadlineNote document={current} />}
          {!compact && <FiscalEvents events={current.events} />}
          <FiscalDocumentActions saleId={saleId} document={current} />
          {manage && <DocumentManageActions document={current} onAction={onAction} />}
        </div>
      )}
      {manage && fiscal.canReissue && (
        <div>
          <Button size="sm" variant="secondary" onClick={() => setAction({ kind: 'reissue', document: null })}>
            Emitir a nota de novo
          </Button>
        </div>
      )}
      {!compact && history.length > 0 && (
        <div className="mt-1 border-t border-border pt-2">
          <p className="mb-1 text-xs font-medium text-muted">Tentativas anteriores</p>
          <ul className="flex flex-col gap-2">
            {history.map((document) => (
              <li key={document.id} className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  {documentTitle(document)} · {STATUS_LABELS[document.status] ?? document.status}
                  {document.reason ? ` · ${document.reason}` : ''}
                </span>
                <FiscalDocumentActions saleId={saleId} document={document} />
                <div className="w-full">
                  <VoidDeadlineNote document={document} />
                  <FiscalEvents events={document.events} />
                </div>
                {manage && <DocumentManageActions document={document} onAction={onAction} />}
              </li>
            ))}
          </ul>
        </div>
      )}
      {action && action.document && (action.kind === 'cancel' || action.kind === 'void' || action.kind === 'correction-letter') && (
        <FiscalTextDialog saleId={saleId} document={action.document} kind={action.kind} onClose={() => setAction(null)} />
      )}
      {action && (action.kind === 'correct' || action.kind === 'reissue') && <FiscalConfirmDialog saleId={saleId} document={action.document} kind={action.kind} onClose={() => setAction(null)} />}
    </div>
  );
}
