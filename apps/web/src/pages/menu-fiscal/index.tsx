import { DAV_AGING_WARNING_DAYS, DAV_HOLD_LABELS, DAV_OVERDUE_DAYS, formatDate, formatDocument, formatMoney, formatPhoneBR, PAF_ARCHITECTURE_LABELS, type DavFileFilter, type DavHoldCode, type PafArchitecture, type PafStockScope } from '@loja/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FileArchive, FileCode2, FileSignature } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { Button } from '@/components/ui/button.tsx';
import { Segmented } from '@/components/ui/controls.tsx';
import { Field } from '@/components/ui/field.tsx';
import { Input, NativeSelect } from '@/components/ui/input.tsx';
import { Card, CardHeader, PageHeader, Skeleton } from '@/components/ui/misc.tsx';
import { api, ApiError, downloadFile, errorMessage } from '@/lib/api.ts';
import { useAuth } from '@/lib/auth.tsx';
import { useToast } from '@/lib/toast.tsx';

interface PafProgram {
  name: string;
  version: string;
  versionDate: string;
  developer: { cnpj: string; name: string; stateRegistration: string | null; cityRegistration: string | null; address: string | null; phone: string | null; technician: string | null };
  databaseArchitecture: PafArchitecture;
  systemArchitecture: PafArchitecture;
  cloudProvider: string | null;
}

interface IncompleteProduct {
  id: string;
  code: number;
  name: string;
  missing: string[];
}

interface AgingDav {
  id: string;
  number: string;
  title: string;
  issuedAt: string;
  totalCents: number;
  saleId: string | null;
  serviceOrderId: string | null;
  customerName: string | null;
  holdCode: DavHoldCode | null;
  holdReason: string | null;
  ageDays: number;
}

interface AgingList {
  total: number;
  items: AgingDav[];
}

interface MenuFiscalView {
  linked: boolean;
  program: PafProgram | null;
  incompleteProducts: { total: number; items: IncompleteProduct[] };
  davAging: { overdue: AgingList; warning: AgingList; held: { total: number }; autoEmission: boolean };
}

interface AgingRun {
  result: { emitted: string[]; reconciled: string[]; reopened: string[]; held: { number: string; code: DavHoldCode }[]; failed: { number: string; error: string }[] };
}

const DAV_FILTER_OPTIONS = [
  { value: 'all', label: 'Totalidade dos DAV' },
  { value: 'open', label: 'DAV em aberto' },
  { value: 'invoiced', label: 'DAV associados a uma nota' },
  { value: 'closed', label: 'DAV baixados' },
] as const satisfies readonly { value: DavFileFilter; label: string }[];

const STOCK_OPTIONS = [
  { value: 'total', label: 'Estoque total' },
  { value: 'partial', label: 'Estoque parcial' },
] as const satisfies readonly { value: PafStockScope; label: string }[];

const MODEL_OPTIONS = [
  { value: '65', label: 'NFC-e (modelo 65)' },
  { value: '55', label: 'NF-e (modelo 55)' },
] as const;

function isoToBr(value: string): string {
  const [year, month, day] = value.split('-');
  return `${day}/${month}/${year}`;
}

function Info({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="text-sm break-words">{children || '—'}</dd>
    </div>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="rounded-md border border-warning/40 bg-warning/10 px-4 py-3 text-sm">
      {children}
    </div>
  );
}

function Identification({ program }: { program: PafProgram }) {
  const developer = program.developer;
  return (
    <Card>
      <CardHeader title="Identificação do PAF-NFC-e" description="Empresa desenvolvedora, programa e arquitetura." />
      <dl className="grid grid-cols-1 gap-4 p-4 sm:grid-cols-2 xl:grid-cols-3">
        <Info label="Desenvolvedora">{developer.name}</Info>
        <Info label="CNPJ da desenvolvedora">{formatDocument(developer.cnpj)}</Info>
        <Info label="Inscrição estadual / municipal">{[developer.stateRegistration, developer.cityRegistration].filter(Boolean).join(' / ')}</Info>
        <Info label="Endereço">{developer.address}</Info>
        <Info label="Telefone">{developer.phone ? formatPhoneBR(developer.phone) : null}</Info>
        <Info label="Responsável técnico">{developer.technician}</Info>
        <Info label="Programa">{program.name}</Info>
        <Info label="Versão">{program.version}</Info>
        <Info label="Última atualização da versão">{isoToBr(program.versionDate)}</Info>
        <Info label="Banco de dados">{PAF_ARCHITECTURE_LABELS[program.databaseArchitecture]}</Info>
        <Info label="Execução do programa">{PAF_ARCHITECTURE_LABELS[program.systemArchitecture]}</Info>
        <Info label="Provedor da nuvem">{program.cloudProvider}</Info>
      </dl>
    </Card>
  );
}

function IncompleteList({ incomplete }: { incomplete: MenuFiscalView['incompleteProducts'] }) {
  return (
    <Notice>
      <p>
        <strong className="font-semibold">
          {incomplete.total === 1 ? 'Um produto está' : `${incomplete.total} produtos estão`} sem todos os campos da tabela de mercadorias.
        </strong>{' '}
        O arquivo só é gerado com o cadastro completo. Complete em <Link to="/produtos" className="text-primary-text underline">Produtos</Link>, na parte Menu Fiscal.
      </p>
      <ul className="mt-2 flex flex-col gap-1 text-xs">
        {incomplete.items.map((product) => (
          <li key={product.id}>
            <span className="num font-medium">{product.code}</span> {product.name}: falta {product.missing.join(', ')}
          </li>
        ))}
        {incomplete.total > incomplete.items.length && <li>e mais {incomplete.total - incomplete.items.length}.</li>}
      </ul>
    </Notice>
  );
}

function PafRecords({ view, onRefresh }: { view: MenuFiscalView; onRefresh(): void }) {
  const toast = useToast();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [scope, setScope] = useState<PafStockScope>('total');
  const [query, setQuery] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const blocked = !view.linked || !view.program;

  const generate = async () => {
    setErrors({});
    setBusy(true);
    try {
      const { filename } = await downloadFile('POST', '/api/menu-fiscal/registros', { from: from || null, to: to || null, stockScope: scope, stockQuery: scope === 'partial' ? query : null });
      toast.success('Arquivo gerado', filename);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'VALIDATION') setErrors(error.fieldErrors());
      else toast.error('Não foi possível gerar o arquivo', errorMessage(error));
      if (error instanceof ApiError && error.code === 'PAF_INCOMPLETE') onRefresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader
        title="Registros do PAF-NFC-e"
        description="Arquivo I, assinado com o certificado da loja: tabela de mercadorias, estoque, meios de pagamento e notas emitidas no período."
      />
      <div className="flex flex-col gap-4 p-4">
        {view.incompleteProducts.total > 0 && <IncompleteList incomplete={view.incompleteProducts} />}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="De" error={errors.from} hint="Vazio: desde a primeira nota">
            <Input type="date" value={from} onChange={(event) => setFrom(event.target.value)} />
          </Field>
          <Field label="Até" error={errors.to} hint="Vazio: até hoje">
            <Input type="date" value={to} onChange={(event) => setTo(event.target.value)} />
          </Field>
        </div>
        <div className="flex flex-col gap-2">
          <Segmented<PafStockScope> label="Estoque" value={scope} onChange={setScope} options={STOCK_OPTIONS} className="self-start" />
          <p className="text-xs text-muted">O estoque sai como estava na abertura do dia, o momento da primeira nota emitida hoje.</p>
        </div>
        {scope === 'partial' && (
          <Field label="Código ou descrição da mercadoria" error={errors.stockQuery}>
            <Input value={query} onChange={(event) => setQuery(event.target.value)} maxLength={100} />
          </Field>
        )}
        <div>
          <Button variant="primary" onClick={generate} loading={busy} disabled={blocked}>
            <FileCode2 /> Gerar arquivo
          </Button>
        </div>
      </div>
    </Card>
  );
}

function NotesExport({ view }: { view: MenuFiscalView }) {
  const toast = useToast();
  const [model, setModel] = useState<'65' | '55'>('65');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const download = async () => {
    setErrors({});
    setBusy(true);
    try {
      const query = new URLSearchParams({ model, ...(from ? { from } : {}), ...(to ? { to } : {}) });
      const { filename, headers } = await downloadFile('GET', `/api/menu-fiscal/exportacao?${query}`);
      const total = Number(headers.get('x-total-arquivos') ?? 0);
      toast.success(total === 1 ? 'Um arquivo no zip' : `${total} arquivos no zip`, filename);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'VALIDATION') setErrors(error.fieldErrors());
      else toast.error('Não foi possível baixar o XML', errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader title="XML das notas" description="Notas emitidas, inclusive em contingência, e os eventos registrados, por período e modelo." />
      <div className="flex flex-col gap-4 p-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <Field label="Modelo" error={errors.model}>
            <NativeSelect value={model} onChange={(event) => setModel(event.target.value as '65' | '55')}>
              {MODEL_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </NativeSelect>
          </Field>
          <Field label="De" error={errors.from}>
            <Input type="date" value={from} onChange={(event) => setFrom(event.target.value)} />
          </Field>
          <Field label="Até" error={errors.to}>
            <Input type="date" value={to} onChange={(event) => setTo(event.target.value)} />
          </Field>
        </div>
        <div>
          <Button variant="secondary" onClick={download} loading={busy} disabled={!view.linked}>
            <FileArchive /> Baixar XML
          </Button>
        </div>
      </div>
    </Card>
  );
}

function DavLink({ dav }: { dav: AgingDav }) {
  const to = dav.serviceOrderId ? `/os/${dav.serviceOrderId}` : dav.saleId ? `/vendas/${dav.saleId}` : null;
  const label = `DAV ${dav.number}`;
  return to ? (
    <Link to={to} className="num font-medium text-primary-text underline">
      {label}
    </Link>
  ) : (
    <span className="num font-medium">{label}</span>
  );
}

function AgingItems({ list }: { list: AgingList }) {
  return (
    <ul className="mt-2 flex flex-col gap-1.5 text-xs">
      {list.items.map((dav) => (
        <li key={dav.number}>
          <DavLink dav={dav} /> ({dav.title.toLowerCase()}) de {formatDate(dav.issuedAt)}, {dav.ageDays} dias, {formatMoney(dav.totalCents)}
          {dav.customerName ? `, ${dav.customerName}` : ''}
          {dav.holdCode && (
            <span className="block text-muted">
              {DAV_HOLD_LABELS[dav.holdCode]}. {dav.holdReason}
            </span>
          )}
        </li>
      ))}
      {list.total > list.items.length && <li>e mais {list.total - list.items.length}.</li>}
    </ul>
  );
}

function DavAging({ aging }: { aging: MenuFiscalView['davAging'] }) {
  const toast = useToast();
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const canRun = aging.autoEmission && can('fiscal.manage') && aging.overdue.total > 0;

  const run = async () => {
    setBusy(true);
    try {
      const { result } = await api.post<AgingRun>('/api/menu-fiscal/davs/aging', {});
      const parts = [
        result.emitted.length > 0 && `${result.emitted.length} NFC-e no simulador`,
        result.reconciled.length > 0 && `${result.reconciled.length} já tinham nota`,
        result.held.length > 0 && `${result.held.length} retidos com explicação`,
        result.reopened.length > 0 && `${result.reopened.length} voltaram por nota recusada`,
        result.failed.length > 0 && `${result.failed.length} com falha`,
      ].filter(Boolean);
      toast.success('Rotina dos DAV concluída', parts.join(', ') || 'Nada a fazer.');
      await queryClient.invalidateQueries({ queryKey: ['menu-fiscal'] });
    } catch (error) {
      toast.error('A rotina dos DAV não rodou', errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {aging.overdue.total > 0 && (
        <Notice>
          <p>
            <strong className="font-semibold">
              {aging.overdue.total === 1 ? 'Um DAV está' : `${aging.overdue.total} DAV estão`} em aberto há mais de {DAV_OVERDUE_DAYS} dias.
            </strong>{' '}
            {aging.autoEmission
              ? 'Nesta instalação a NFC-e automática roda só contra o simulador. Os que dependem de decisão fiscal ficam retidos com a explicação.'
              : 'Pela regra do PAF-NFC-e eles devem virar nota fiscal. A emissão automática está desligada aqui: converta em venda ou dê baixa com o motivo quando não houver pagamento.'}
          </p>
          <AgingItems list={aging.overdue} />
          {canRun && (
            <Button size="sm" variant="outline" className="mt-3" loading={busy} onClick={() => void run()}>
              Rodar a rotina no simulador
            </Button>
          )}
        </Notice>
      )}
      {aging.warning.total > 0 && (
        <div role="status" className="rounded-md border border-border px-4 py-3 text-sm">
          <p>
            <strong className="font-semibold">
              {aging.warning.total === 1 ? 'Um DAV passou' : `${aging.warning.total} DAV passaram`} de {DAV_AGING_WARNING_DAYS} dias em aberto.
            </strong>{' '}
            Depois de {DAV_OVERDUE_DAYS} dias eles entram na regra da NFC-e automática.
          </p>
          <AgingItems list={aging.warning} />
        </div>
      )}
    </>
  );
}

function DavControl({ view }: { view: MenuFiscalView }) {
  const toast = useToast();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [status, setStatus] = useState<DavFileFilter>('all');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const generate = async () => {
    setErrors({});
    setBusy(true);
    try {
      const { filename } = await downloadFile('POST', '/api/menu-fiscal/davs', { from: from || null, to: to || null, status });
      toast.success('Arquivo gerado', filename);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'VALIDATION') setErrors(error.fieldErrors());
      else toast.error('Não foi possível gerar o arquivo', errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader title="Controle dos DAV" description="Arquivo III, assinado com o certificado da loja: orçamentos de balcão e ordens de serviço emitidos no período, com itens e alterações." />
      <div className="flex flex-col gap-4 p-4">
        <DavAging aging={view.davAging} />
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <Field label="Situação" error={errors.status}>
            <NativeSelect value={status} onChange={(event) => setStatus(event.target.value as DavFileFilter)}>
              {DAV_FILTER_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </NativeSelect>
          </Field>
          <Field label="De" error={errors.from} hint="Vazio: desde o primeiro DAV">
            <Input type="date" value={from} onChange={(event) => setFrom(event.target.value)} />
          </Field>
          <Field label="Até" error={errors.to} hint="Vazio: até hoje">
            <Input type="date" value={to} onChange={(event) => setTo(event.target.value)} />
          </Field>
        </div>
        <div>
          <Button variant="secondary" onClick={generate} loading={busy} disabled={!view.linked || !view.program}>
            <FileSignature /> Gerar arquivo dos DAV
          </Button>
        </div>
      </div>
    </Card>
  );
}

function OtherFiles() {
  return (
    <Card>
      <CardHeader title="Outros arquivos" />
      <ul className="flex flex-col divide-y divide-border">
        <li className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="min-w-0">
            <p className="text-sm font-medium">Requisições externas</p>
            <p className="text-xs text-muted">Não se aplica: a loja não recebe pedidos de outro aplicativo.</p>
          </div>
        </li>
      </ul>
    </Card>
  );
}

export function MenuFiscalPage() {
  const query = useQuery({ queryKey: ['menu-fiscal'], queryFn: () => api.get<MenuFiscalView>('/api/menu-fiscal') });

  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Menu Fiscal" description="Arquivos do PAF-NFC-e para a fiscalização. Qualquer usuário da loja pode gerar." />
      {query.isLoading && <Skeleton className="h-96 w-full" />}
      {query.error && <Notice>{errorMessage(query.error)}</Notice>}
      {query.data && (
        <>
          {!query.data.program && <Notice>A identificação do PAF-NFC-e (programa, versão, desenvolvedora e arquitetura) ainda não foi configurada nesta instalação.</Notice>}
          {!query.data.linked && <Notice>A loja ainda não está ligada ao emissor fiscal. Os arquivos saem depois do vínculo.</Notice>}
          {query.data.program && <Identification program={query.data.program} />}
          <PafRecords view={query.data} onRefresh={() => void query.refetch()} />
          <NotesExport view={query.data} />
          <DavControl view={query.data} />
          <OtherFiles />
        </>
      )}
    </div>
  );
}
