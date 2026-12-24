import { FISCAL_STATE_REGISTRATION_INDICATORS, FISCAL_STATE_REGISTRATION_LABELS, fiscalRecipientSchema, type FiscalStateRegistrationIndicator } from '@loja/shared';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { CheckboxField } from '@/components/ui/controls.tsx';
import { Dialog, DialogContent } from '@/components/ui/dialog.tsx';
import { Field } from '@/components/ui/field.tsx';
import { Input, NativeSelect } from '@/components/ui/input.tsx';
import { maskDocument } from '@/components/ui/masked.tsx';

export interface FiscalRecipientForm {
  document: string;
  name: string;
  stateRegistrationIndicator: FiscalStateRegistrationIndicator;
  stateRegistration: string;
  email: string;
  finalConsumer: boolean;
  logradouro: string;
  numero: string;
  complemento: string;
  bairro: string;
  codigoMunicipio: string;
  municipio: string;
  uf: string;
  cep: string;
}

export const EMPTY_RECIPIENT: FiscalRecipientForm = {
  document: '',
  name: '',
  stateRegistrationIndicator: 'contribuinte',
  stateRegistration: '',
  email: '',
  finalConsumer: false,
  logradouro: '',
  numero: '',
  complemento: '',
  bairro: '',
  codigoMunicipio: '',
  municipio: '',
  uf: 'SC',
  cep: '',
};

export function recipientBody(form: FiscalRecipientForm) {
  return {
    document: form.document,
    name: form.name,
    stateRegistrationIndicator: form.stateRegistrationIndicator,
    stateRegistration: form.stateRegistration || null,
    email: form.email || null,
    finalConsumer: form.stateRegistrationIndicator === 'nao_contribuinte' ? true : form.finalConsumer,
    address: {
      logradouro: form.logradouro,
      numero: form.numero,
      complemento: form.complemento || null,
      bairro: form.bairro,
      codigoMunicipio: form.codigoMunicipio,
      municipio: form.municipio,
      uf: form.uf.toUpperCase(),
      cep: form.cep,
    },
  };
}

function maskRecipientDocument(value: string): string {
  const upper = value.toUpperCase();
  if (/[A-Z]/.test(upper)) return upper.replace(/[^0-9A-Z]/g, '').slice(0, 14);
  return maskDocument(upper);
}

const ERROR_FIELDS: Record<string, keyof FiscalRecipientForm> = {
  'address.logradouro': 'logradouro',
  'address.numero': 'numero',
  'address.complemento': 'complemento',
  'address.bairro': 'bairro',
  'address.codigoMunicipio': 'codigoMunicipio',
  'address.municipio': 'municipio',
  'address.uf': 'uf',
  'address.cep': 'cep',
};

export function recipientErrors(issues: { path: PropertyKey[]; message: string }[]): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const issue of issues) {
    const path = issue.path.map(String).join('.');
    const key = ERROR_FIELDS[path] ?? path;
    errors[key] ??= issue.message;
  }
  return errors;
}

export function RecipientDialog({
  open,
  onOpenChange,
  initial,
  onSave,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  initial: FiscalRecipientForm | null;
  onSave(form: FiscalRecipientForm): void;
}) {
  const [form, setForm] = useState<FiscalRecipientForm>(initial ?? EMPTY_RECIPIENT);
  const [errors, setErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    if (open) {
      setForm(initial ?? EMPTY_RECIPIENT);
      setErrors({});
    }
  }, [open, initial]);

  const set = <K extends keyof FiscalRecipientForm>(key: K, value: FiscalRecipientForm[K]) => setForm((current) => ({ ...current, [key]: value }));
  const text = (key: keyof FiscalRecipientForm, label: string, options: { required?: boolean; inputMode?: 'numeric' | 'email'; maxLength?: number; className?: string; hint?: string } = {}) => (
    <Field label={label} required={options.required} hint={options.hint} error={errors[key]} className={options.className}>
      <Input value={String(form[key])} inputMode={options.inputMode} maxLength={options.maxLength} onChange={(event) => set(key, event.target.value as never)} />
    </Field>
  );

  const save = () => {
    const parsed = fiscalRecipientSchema.safeParse(recipientBody(form));
    if (!parsed.success) {
      setErrors(recipientErrors(parsed.error.issues));
      return;
    }
    onSave(form);
    onOpenChange(false);
  };

  const contributor = form.stateRegistrationIndicator === 'contribuinte';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="NF-e para empresa"
        description="Com CNPJ, ou CPF de produtor rural com inscrição estadual, a venda sai com NF-e (modelo 55) no nome do comprador. CPF sem inscrição sai em NFC-e com o CPF. Confira os dados com o cliente: o emissor não corrige cadastro errado."
        size="lg"
        footer={
          <>
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              Voltar
            </Button>
            <Button variant="primary" onClick={save}>
              Usar estes dados
            </Button>
          </>
        }
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="CNPJ ou CPF" required error={errors.document}>
            <Input value={form.document} placeholder="00.000.000/0000-00" onChange={(event) => set('document', maskRecipientDocument(event.target.value))} />
          </Field>
          {text('name', 'Razão social ou nome', { required: true, maxLength: 60 })}
          <Field label="Inscrição estadual" error={errors.stateRegistrationIndicator}>
            <NativeSelect
              value={form.stateRegistrationIndicator}
              onChange={(event) => {
                const indicator = event.target.value as FiscalStateRegistrationIndicator;
                setForm((current) => ({ ...current, stateRegistrationIndicator: indicator, stateRegistration: indicator === 'contribuinte' ? current.stateRegistration : '', finalConsumer: indicator === 'nao_contribuinte' ? true : current.finalConsumer }));
              }}
            >
              {FISCAL_STATE_REGISTRATION_INDICATORS.map((indicator) => (
                <option key={indicator} value={indicator}>
                  {FISCAL_STATE_REGISTRATION_LABELS[indicator]}
                </option>
              ))}
            </NativeSelect>
          </Field>
          {contributor ? text('stateRegistration', 'Número da inscrição estadual', { required: true, inputMode: 'numeric', maxLength: 14 }) : <div className="hidden sm:block" />}
          {text('email', 'E-mail para o XML', { inputMode: 'email', maxLength: 60 })}
          <div className="flex items-end pb-1">
            <CheckboxField
              label="Consumidor final"
              description="Desmarque se a empresa vai revender ou usar na produção."
              checked={form.stateRegistrationIndicator === 'nao_contribuinte' ? true : form.finalConsumer}
              disabled={form.stateRegistrationIndicator === 'nao_contribuinte'}
              onCheckedChange={(checked) => set('finalConsumer', checked === true)}
            />
          </div>
          {text('logradouro', 'Logradouro', { required: true, maxLength: 60, className: 'sm:col-span-2' })}
          {text('numero', 'Número', { required: true, maxLength: 60 })}
          {text('complemento', 'Complemento', { maxLength: 60 })}
          {text('bairro', 'Bairro', { required: true, maxLength: 60 })}
          {text('cep', 'CEP', { required: true, inputMode: 'numeric', maxLength: 9 })}
          {text('municipio', 'Município', { required: true, maxLength: 60 })}
          {text('codigoMunicipio', 'Código do município (IBGE)', { required: true, inputMode: 'numeric', maxLength: 7 })}
          {text('uf', 'UF', { required: true, maxLength: 2, hint: 'Por enquanto só para o mesmo estado da loja.' })}
        </div>
      </DialogContent>
    </Dialog>
  );
}
