import {
  FISCAL_ENVIRONMENT_LABELS,
  FISCAL_ENVIRONMENTS,
  FISCAL_MODEL_LABELS,
  FISCAL_REGIME_LABELS,
  FISCAL_REGIMES,
  formatDate,
  formatDateTime,
  parseDayKey,
  type FiscalEnvironment,
  type FiscalModel,
  type FiscalRegime,
  type VoidDeadline,
} from '@loja/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { SectionLoader } from '@/components/layout/loader.tsx';
import { Button } from '@/components/ui/button.tsx';
import { SwitchField } from '@/components/ui/controls.tsx';
import { ConfirmDialog } from '@/components/ui/dialog.tsx';
import { Field } from '@/components/ui/field.tsx';
import { Input, NativeSelect } from '@/components/ui/input.tsx';
import { maskDocument } from '@/components/ui/masked.tsx';
import { Badge } from '@/components/ui/misc.tsx';
import { api, ApiError, errorMessage } from '@/lib/api.ts';
import { useToast } from '@/lib/toast.tsx';
import { SaveButton, SettingsSection } from './shared.tsx';

interface FiscalIssuer {
  razaoSocial: string;
  nomeFantasia: string | null;
  inscricaoEstadual: string;
  regime: FiscalRegime;
  logradouro: string;
  numero: string;
  complemento: string | null;
  bairro: string;
  codigoMunicipio: string;
  municipio: string;
  uf: string;
  cep: string;
  telefone: string | null;
}

export interface FiscalSettingsView {
  saved: boolean;
  enabled: boolean;
  environment: FiscalEnvironment;
  cnpj: string | null;
  issuer: FiscalIssuer | null;
  nfceSeries: number;
  nfeSeries: number | null;
  pisCofinsCst: string | null;
  linked: boolean;
  linkedAt: string | null;
  pausedReason: string | null;
  pausedAt: string | null;
  platform: { available: boolean; productionAllowed: boolean };
  emissions?: Partial<Record<'pending' | 'accepted' | 'invalid' | 'parked', number>>;
  pendingVoids?: PendingVoid[];
  syncError?: string | null;
}

interface PendingVoid {
  documentId: string;
  saleId: string;
  saleNumber: string | null;
  model: number;
  series: number;
  number: number;
  deadline: VoidDeadline | null;
  voiding: boolean;
}

function voidBadge(row: PendingVoid) {
  if (row.voiding) return <Badge tone="muted">Inutilização em andamento</Badge>;
  if (!row.deadline) return <Badge tone="danger">Prazo não identificado</Badge>;
  const day = formatDate(parseDayKey(row.deadline.day));
  if (row.deadline.state === 'overdue') return <Badge tone="danger">Prazo venceu em {day}</Badge>;
  return <Badge tone={row.deadline.state === 'due' ? 'danger' : 'warning'}>Inutilizar até {day}</Badge>;
}

function PendingVoids({ rows }: { rows: PendingVoid[] }) {
  if (rows.length === 0) return null;
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border p-3 text-sm">
      <div>
        <p className="font-medium">Números rejeitados a inutilizar</p>
        <p className="text-muted">A SEFAZ aceita a inutilização até o dia 10 do mês seguinte ao da emissão. Abra a venda e use "Inutilizar número".</p>
      </div>
      <ul className="flex flex-col gap-2">
        {rows.map((row) => (
          <li key={row.documentId} className="flex flex-wrap items-center justify-between gap-2">
            <Link to={`/vendas/${row.saleId}`} className="text-primary-text hover:underline">
              {row.saleNumber ? `Venda ${row.saleNumber}` : 'Venda'} · {FISCAL_MODEL_LABELS[row.model as FiscalModel] ?? `Modelo ${row.model}`} {row.number} série {row.series}
            </Link>
            {voidBadge(row)}
          </li>
        ))}
      </ul>
    </div>
  );
}

interface FiscalForm {
  environment: FiscalEnvironment;
  cnpj: string;
  razaoSocial: string;
  nomeFantasia: string;
  inscricaoEstadual: string;
  regime: FiscalRegime;
  logradouro: string;
  numero: string;
  complemento: string;
  bairro: string;
  codigoMunicipio: string;
  municipio: string;
  uf: string;
  cep: string;
  telefone: string;
  nfceSeries: string;
  nfeSeries: string;
  pisCofinsCst: string;
}

function fromView(view: FiscalSettingsView): FiscalForm {
  const issuer = view.issuer;
  return {
    environment: view.environment,
    cnpj: view.cnpj ? maskDocument(view.cnpj) : '',
    razaoSocial: issuer?.razaoSocial ?? '',
    nomeFantasia: issuer?.nomeFantasia ?? '',
    inscricaoEstadual: issuer?.inscricaoEstadual ?? '',
    regime: issuer?.regime ?? 'simples_nacional',
    logradouro: issuer?.logradouro ?? '',
    numero: issuer?.numero ?? '',
    complemento: issuer?.complemento ?? '',
    bairro: issuer?.bairro ?? '',
    codigoMunicipio: issuer?.codigoMunicipio ?? '',
    municipio: issuer?.municipio ?? '',
    uf: issuer?.uf ?? '',
    cep: issuer?.cep ?? '',
    telefone: issuer?.telefone ?? '',
    nfceSeries: String(view.nfceSeries),
    nfeSeries: view.nfeSeries === null ? '' : String(view.nfeSeries),
    pisCofinsCst: view.pisCofinsCst ?? '',
  };
}

function toBody(form: FiscalForm) {
  return {
    ...form,
    nomeFantasia: form.nomeFantasia || null,
    complemento: form.complemento || null,
    telefone: form.telefone || null,
    uf: form.uf.toUpperCase(),
    nfceSeries: Number(form.nfceSeries),
    nfeSeries: form.nfeSeries === '' ? null : Number(form.nfeSeries),
  };
}

export function useFiscalSettings(enabled = true) {
  return useQuery({ queryKey: ['fiscal-settings'], queryFn: () => api.get<FiscalSettingsView>('/api/fiscal/settings'), enabled });
}

function StatusSection({ view }: { view: FiscalSettingsView }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [toggling, setToggling] = useState(false);
  const [confirmResume, setConfirmResume] = useState(false);
  const [resuming, setResuming] = useState(false);
  const refresh = () => Promise.all([queryClient.invalidateQueries({ queryKey: ['fiscal-settings'] }), queryClient.invalidateQueries({ queryKey: ['settings'] })]);

  const toggle = async (enabled: boolean) => {
    setToggling(true);
    try {
      await api.put('/api/fiscal/enabled', { enabled });
      await refresh();
      toast.success(enabled ? 'Emissão de NFC-e ligada' : 'Emissão de NFC-e desligada');
    } catch (error) {
      toast.error('Não foi possível mudar a emissão', errorMessage(error));
    } finally {
      setToggling(false);
    }
  };

  const resume = async () => {
    setResuming(true);
    try {
      await api.post('/api/fiscal/resume');
      await refresh();
      setConfirmResume(false);
      toast.success('Emissão retomada', 'As notas que aguardavam vão ser enviadas.');
    } catch (error) {
      toast.error('Não foi possível retomar', errorMessage(error));
    } finally {
      setResuming(false);
    }
  };

  const waiting = (view.emissions?.pending ?? 0) + (view.emissions?.parked ?? 0);
  const voids = view.pendingVoids ?? [];
  const urgentVoids = voids.some((row) => !row.voiding && row.deadline?.state !== 'open');
  return (
    <SettingsSection
      title="Emissão de NFC-e"
      description="Com a emissão ligada, cada venda do PDV sai com NFC-e. O certificado digital e o CSC são enviados do servidor direto ao emissor; não passam pelo navegador."
    >
      <div className="grid gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={view.environment === 'producao' ? 'primary' : 'info'}>{FISCAL_ENVIRONMENT_LABELS[view.environment]}</Badge>
          {view.linked ? <Badge tone="success">Vinculada ao emissor</Badge> : <Badge tone="warning">Aguardando vínculo no servidor</Badge>}
          {view.pausedReason && <Badge tone="danger">Pausada</Badge>}
          {waiting > 0 && <Badge tone="warning">{waiting === 1 ? '1 nota aguardando envio' : `${waiting} notas aguardando envio`}</Badge>}
          {(view.emissions?.invalid ?? 0) > 0 && <Badge tone="danger">{view.emissions!.invalid === 1 ? '1 nota recusada' : `${view.emissions!.invalid} notas recusadas`}</Badge>}
          {voids.length > 0 && <Badge tone={urgentVoids ? 'danger' : 'warning'}>{voids.length === 1 ? '1 número a inutilizar' : `${voids.length} números a inutilizar`}</Badge>}
        </div>
        <PendingVoids rows={voids} />
        {!view.platform.available && <p className="text-sm text-muted">O emissor fiscal ainda não está configurado nesta instalação. Fale com o suporte.</p>}
        {view.pausedReason && (
          <div className="flex flex-col gap-2 rounded-lg border border-warning/30 bg-warning/10 p-3 text-sm sm:flex-row sm:items-center sm:justify-between">
            <p>
              Emissão pausada{view.pausedAt ? ` em ${formatDateTime(view.pausedAt)}` : ''}: {view.pausedReason}.
            </p>
            <Button size="sm" variant="secondary" className="shrink-0" onClick={() => setConfirmResume(true)}>
              Retomar emissão
            </Button>
          </div>
        )}
        <SwitchField
          label="Emitir NFC-e nas vendas do PDV"
          description={view.linked ? 'Desligada, a venda funciona como antes, só com o comprovante da loja.' : 'Liga depois que a loja for vinculada ao emissor no servidor.'}
          checked={view.enabled}
          disabled={toggling || (!view.enabled && (!view.linked || Boolean(view.pausedReason)))}
          onCheckedChange={(checked) => void toggle(checked)}
        />
      </div>
      <ConfirmDialog
        open={confirmResume}
        onOpenChange={setConfirmResume}
        title="Retomar a emissão?"
        description="Confira antes com o suporte se as notas emitidas no período batem com o emissor. As vendas que aguardavam nota vão ser enviadas agora."
        confirmLabel="Retomar"
        loading={resuming}
        onConfirm={() => void resume()}
      />
    </SettingsSection>
  );
}

export function FiscalTab() {
  const settings = useFiscalSettings();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [form, setForm] = useState<FiscalForm | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (settings.data) setForm(fromView(settings.data));
  }, [settings.data]);

  if (settings.error) return <p className="text-sm text-danger-text">{errorMessage(settings.error)}</p>;
  if (!form || !settings.data) return <SectionLoader />;
  const view = settings.data;
  const dirty = JSON.stringify(fromView(view)) !== JSON.stringify(form);
  const set = <K extends keyof FiscalForm>(key: K, value: FiscalForm[K]) => setForm((current) => (current ? { ...current, [key]: value } : current));
  const text = (key: keyof FiscalForm, label: string, options: { required?: boolean; hint?: string; inputMode?: 'numeric'; maxLength?: number; className?: string } = {}) => (
    <Field label={label} required={options.required} hint={options.hint} error={errors[key]} className={options.className}>
      <Input value={form[key]} inputMode={options.inputMode} maxLength={options.maxLength} onChange={(event) => set(key, event.target.value as never)} />
    </Field>
  );

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setErrors({});
    try {
      const saved = await api.put<FiscalSettingsView>('/api/fiscal/settings', toBody(form));
      await queryClient.invalidateQueries({ queryKey: ['fiscal-settings'] });
      if (saved.syncError) toast.error('Dados salvos na loja', saved.syncError);
      else toast.success('Dados fiscais salvos');
    } catch (error) {
      if (error instanceof ApiError && error.code === 'VALIDATION') setErrors(error.fieldErrors());
      else toast.error('Não foi possível salvar', errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <StatusSection view={view} />
      <form onSubmit={submit} noValidate>
        <SettingsSection
          title="Emitente"
          description="Dados que saem na nota. Confira com o contador: o emissor não corrige cadastro errado."
          footer={<SaveButton loading={saving} dirty={dirty} />}
        >
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <Field label="CNPJ" required error={errors.cnpj} hint={view.linked ? 'A troca de CNPJ de uma loja vinculada é feita no servidor.' : undefined}>
              <Input value={form.cnpj} inputMode="numeric" disabled={view.linked} onChange={(event) => set('cnpj', maskDocument(event.target.value))} />
            </Field>
            <Field label="Ambiente" error={errors.environment} hint={view.linked ? 'A troca de ambiente de uma loja vinculada é feita no servidor.' : undefined}>
              <NativeSelect value={form.environment} disabled={view.linked} onChange={(event) => set('environment', event.target.value as FiscalEnvironment)}>
                {FISCAL_ENVIRONMENTS.map((environment) => (
                  <option key={environment} value={environment} disabled={environment === 'producao' && !view.platform.productionAllowed}>
                    {FISCAL_ENVIRONMENT_LABELS[environment]}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            {text('razaoSocial', 'Razão social', { required: true, maxLength: 60 })}
            {text('nomeFantasia', 'Nome fantasia', { maxLength: 60 })}
            {text('inscricaoEstadual', 'Inscrição estadual', { required: true, inputMode: 'numeric', maxLength: 18 })}
            <Field label="Regime tributário" required error={errors.regime} hint="Por enquanto o PDV emite só no Simples Nacional e MEI (CSOSN).">
              <NativeSelect value={form.regime} onChange={(event) => set('regime', event.target.value as FiscalRegime)}>
                {FISCAL_REGIMES.map((regime) => (
                  <option key={regime} value={regime}>
                    {FISCAL_REGIME_LABELS[regime]}
                  </option>
                ))}
              </NativeSelect>
            </Field>
          </div>
        </SettingsSection>
        <SettingsSection title="Endereço do emitente" footer={<SaveButton loading={saving} dirty={dirty} />}>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-6">
            {text('logradouro', 'Logradouro', { required: true, maxLength: 60, className: 'md:col-span-4' })}
            {text('numero', 'Número', { required: true, maxLength: 60, className: 'md:col-span-2' })}
            {text('complemento', 'Complemento', { maxLength: 60, className: 'md:col-span-3' })}
            {text('bairro', 'Bairro', { required: true, maxLength: 60, className: 'md:col-span-3' })}
            {text('municipio', 'Município', { required: true, maxLength: 60, className: 'md:col-span-3' })}
            {text('codigoMunicipio', 'Código do município (IBGE)', { required: true, inputMode: 'numeric', maxLength: 7, className: 'md:col-span-2' })}
            {text('uf', 'UF', { required: true, maxLength: 2, className: 'md:col-span-1' })}
            {text('cep', 'CEP', { required: true, inputMode: 'numeric', maxLength: 9, className: 'md:col-span-2' })}
            {text('telefone', 'Telefone', { inputMode: 'numeric', maxLength: 14, className: 'md:col-span-2' })}
          </div>
        </SettingsSection>
        <SettingsSection title="Numeração e tributos" footer={<SaveButton loading={saving} dirty={dirty} />}>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            {text('nfceSeries', 'Série da NFC-e', { required: true, inputMode: 'numeric', maxLength: 3, hint: 'De 0 a 889.' })}
            {text('nfeSeries', 'Série da NF-e', { inputMode: 'numeric', maxLength: 3, hint: 'Em branco, usa a série 1.' })}
            {text('pisCofinsCst', 'CST de PIS e COFINS', { required: true, inputMode: 'numeric', maxLength: 2, hint: 'Defina com o contador. Vale para todos os itens.' })}
          </div>
        </SettingsSection>
      </form>
    </>
  );
}
