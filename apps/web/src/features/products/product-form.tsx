import { CSOSN_CODES, CSOSN_LABELS, formatBps, GOODS_ORIGIN_CODES, GOODS_ORIGIN_LABELS, marginBps, PAF_PRODUCTION_INDICATORS, PAF_PRODUCTION_LABELS } from '@loja/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ImagePlus, Trash2 } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { Button } from '@/components/ui/button.tsx';
import { SwitchField } from '@/components/ui/controls.tsx';
import { Dialog, DialogContent } from '@/components/ui/dialog.tsx';
import { Field } from '@/components/ui/field.tsx';
import { Input, NativeSelect } from '@/components/ui/input.tsx';
import { MoneyInput } from '@/components/ui/masked.tsx';
import { api, ApiError, errorMessage } from '@/lib/api.ts';
import { useAuth } from '@/lib/auth.tsx';
import type { Category, Product } from '@/lib/types.ts';
import { useToast } from '@/lib/toast.tsx';

interface FormValues {
  name: string;
  sku: string;
  barcode: string;
  gtin: string;
  ncm: string;
  cest: string;
  goodsOrigin: string;
  csosn: string;
  cfop: string;
  unit: string;
  ippt: string;
  icmsCst: string;
  icmsRate: string;
  ibsCbsCst: string;
  ibsCbsClass: string;
  ibsStateRate: string;
  ibsCityRate: string;
  categoryId: string;
  costCents: number;
  priceCents: number;
  minStock: number;
  tracksStock: boolean;
  active: boolean;
  estimatedMinutes: number | null;
  photoUrl: string;
  initialStock: number;
}

const empty: FormValues = {
  name: '',
  sku: '',
  barcode: '',
  gtin: '',
  ncm: '',
  cest: '',
  goodsOrigin: '',
  csosn: '',
  cfop: '',
  unit: '',
  ippt: '',
  icmsCst: '',
  icmsRate: '',
  ibsCbsCst: '',
  ibsCbsClass: '',
  ibsStateRate: '',
  ibsCityRate: '',
  categoryId: '',
  costCents: 0,
  priceCents: 0,
  minStock: 0,
  tracksStock: true,
  active: true,
  estimatedMinutes: null,
  photoUrl: '',
  initialStock: 0,
};

const RATE_PATTERN = /^\d{1,2}([.,]\d{1,2})?$/;
const RATE_HINT = 'Em porcentagem, ex.: 17,00';
const RATE_ERROR = 'Use no máximo duas casas decimais, ex.: 17,00';

function rateToBps(text: string): number | null {
  const value = text.trim();
  if (!value) return null;
  const [whole = '0', fraction = ''] = value.split(/[.,]/);
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
}

function bpsToRate(bps: number | null): string {
  return bps === null ? '' : (bps / 100).toFixed(2).replace('.', ',');
}

const FIELD_OF_PATH: Record<string, keyof FormValues> = { icmsRateBps: 'icmsRate', ibsStateRateBps: 'ibsStateRate', ibsCityRateBps: 'ibsCityRate' };

const validRate = (value: string) => !value.trim() || RATE_PATTERN.test(value.trim()) || RATE_ERROR;

interface ProductFormDialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  type: 'product' | 'service';
  product?: Product | null;
}

export function useCategories() {
  return useQuery({ queryKey: ['categories'], queryFn: () => api.get<Category[]>('/api/categories'), staleTime: 60_000 });
}

export function ProductFormDialog({ open, onOpenChange, type, product }: ProductFormDialogProps) {
  const { can } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const categories = useCategories();
  const fileRef = useRef<HTMLInputElement>(null);
  const fiscalHeadingId = useId();
  const pafHeadingId = useId();
  const [uploading, setUploading] = useState(false);
  const form = useForm<FormValues>({ defaultValues: empty });
  const isService = type === 'service';
  const showCost = can('product.cost.view') && !isService;

  useEffect(() => {
    if (!open) return;
    form.reset(
      product
        ? {
            name: product.name,
            sku: product.sku ?? '',
            barcode: product.barcode ?? '',
            gtin: product.gtin ?? '',
            ncm: product.ncm ?? '',
            cest: product.cest ?? '',
            goodsOrigin: product.goodsOrigin === null ? '' : String(product.goodsOrigin),
            csosn: product.csosn ?? '',
            cfop: product.cfop ?? '',
            unit: product.unit ?? '',
            ippt: product.ippt ?? '',
            icmsCst: product.icmsCst ?? '',
            icmsRate: bpsToRate(product.icmsRateBps),
            ibsCbsCst: product.ibsCbsCst ?? '',
            ibsCbsClass: product.ibsCbsClass ?? '',
            ibsStateRate: bpsToRate(product.ibsStateRateBps),
            ibsCityRate: bpsToRate(product.ibsCityRateBps),
            categoryId: product.categoryId ?? '',
            costCents: product.costCents ?? 0,
            priceCents: product.priceCents,
            minStock: product.minStock,
            tracksStock: product.tracksStock,
            active: product.active,
            estimatedMinutes: product.estimatedMinutes,
            photoUrl: product.photoUrl ?? '',
            initialStock: 0,
          }
        : { ...empty, tracksStock: !isService },
    );
  }, [open, product, isService, form]);

  const cost = form.watch('costCents');
  const price = form.watch('priceCents');
  const tracksStock = form.watch('tracksStock');
  const photoUrl = form.watch('photoUrl');
  const margin = marginBps(price, cost);

  const upload = async (file: File) => {
    setUploading(true);
    try {
      const data = new FormData();
      data.append('file', file);
      const result = await api.post<{ url: string }>('/api/uploads', data);
      form.setValue('photoUrl', result.url, { shouldDirty: true });
    } catch (error) {
      toast.error('Não foi possível enviar a foto', errorMessage(error));
    } finally {
      setUploading(false);
    }
  };

  const submit = form.handleSubmit(async (values) => {
    const payload = {
      type,
      name: values.name,
      sku: values.sku || null,
      barcode: isService ? null : values.barcode || null,
      gtin: isService ? null : values.gtin || null,
      ncm: isService ? null : values.ncm || null,
      cest: isService ? null : values.cest || null,
      goodsOrigin: isService || values.goodsOrigin === '' ? null : Number(values.goodsOrigin),
      csosn: isService ? null : values.csosn || null,
      cfop: isService ? null : values.cfop || null,
      unit: isService ? null : values.unit.trim().toUpperCase() || null,
      ippt: isService ? null : values.ippt || null,
      icmsCst: isService ? null : values.icmsCst.trim() || null,
      icmsRateBps: isService ? null : rateToBps(values.icmsRate),
      ibsCbsCst: isService ? null : values.ibsCbsCst.trim() || null,
      ibsCbsClass: isService ? null : values.ibsCbsClass.trim() || null,
      ibsStateRateBps: isService ? null : rateToBps(values.ibsStateRate),
      ibsCityRateBps: isService ? null : rateToBps(values.ibsCityRate),
      categoryId: values.categoryId || null,
      costCents: isService ? 0 : values.costCents,
      priceCents: values.priceCents,
      minStock: isService ? 0 : Number(values.minStock) || 0,
      tracksStock: isService ? false : values.tracksStock,
      active: values.active,
      estimatedMinutes: isService && values.estimatedMinutes ? Number(values.estimatedMinutes) : null,
      photoUrl: values.photoUrl || null,
      ...(product ? {} : { initialStock: Number(values.initialStock) || 0 }),
    };
    try {
      if (product) await api.put(`/api/products/${product.id}`, payload);
      else await api.post('/api/products', payload);
      await queryClient.invalidateQueries({ queryKey: ['products'] });
      await queryClient.invalidateQueries({ queryKey: ['stock-movements'] });
      toast.success(product ? 'Alterações salvas' : isService ? 'Serviço cadastrado' : 'Produto cadastrado', values.name);
      onOpenChange(false);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'VALIDATION') {
        for (const [path, message] of Object.entries(error.fieldErrors())) form.setError(FIELD_OF_PATH[path] ?? (path as keyof FormValues), { message });
      } else toast.error('Não foi possível salvar', errorMessage(error));
    }
  });

  const errors = form.formState.errors;
  const title = product ? (isService ? 'Editar serviço' : 'Editar produto') : isService ? 'Novo serviço' : 'Novo produto';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={title}
        size="lg"
        footer={
          <>
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              Cancelar
            </Button>
            <Button variant="primary" type="submit" form="product-form" loading={form.formState.isSubmitting}>
              Salvar
            </Button>
          </>
        }
      >
        <form id="product-form" onSubmit={submit} className="grid gap-4 sm:grid-cols-2" noValidate>
          <Field label="Nome" required error={errors.name?.message} className="sm:col-span-2">
            <Input autoFocus {...form.register('name', { required: 'Nome é obrigatório' })} />
          </Field>
          {!isService && (
            <>
              <Field label="SKU" error={errors.sku?.message} hint="Código interno">
                <Input autoCapitalize="characters" {...form.register('sku')} />
              </Field>
              <Field label="Código de barras" error={errors.barcode?.message}>
                <Input inputMode="numeric" {...form.register('barcode')} />
              </Field>
            </>
          )}
          <Field label="Categoria" error={errors.categoryId?.message} className={isService ? 'sm:col-span-2' : undefined}>
            <NativeSelect {...form.register('categoryId')}>
              <option value="">Sem categoria</option>
              {categories.data?.map((category) => (
                <option key={category.id} value={category.id}>
                  {category.name}
                </option>
              ))}
            </NativeSelect>
          </Field>
          {isService ? (
            <Field label="Tempo estimado (min)" error={errors.estimatedMinutes?.message}>
              <Input type="number" min={0} inputMode="numeric" {...form.register('estimatedMinutes', { setValueAs: (value) => (value === '' ? null : Number(value)) })} />
            </Field>
          ) : (
            <Field label="Estoque mínimo" error={errors.minStock?.message} hint="Alerta quando ficar abaixo">
              <Input type="number" min={0} inputMode="numeric" {...form.register('minStock', { valueAsNumber: true })} />
            </Field>
          )}
          {showCost && (
            <Field label="Custo" error={errors.costCents?.message} hint={product ? 'Custo médio atual. Entradas de estoque recalculam.' : undefined}>
              <Controller control={form.control} name="costCents" render={({ field }) => <MoneyInput value={field.value} onValueChange={field.onChange} />} />
            </Field>
          )}
          <Field
            label={isService ? 'Preço padrão' : 'Preço de venda'}
            error={errors.priceCents?.message}
            hint={showCost ? (margin === null ? 'Margem: —' : `Margem: ${formatBps(margin)}`) : !isService && price === 0 ? 'Peças com preço zero só são usadas em OS' : undefined}
          >
            <Controller control={form.control} name="priceCents" render={({ field }) => <MoneyInput value={field.value} onValueChange={field.onChange} />} />
          </Field>
          {!isService && !product && tracksStock && (
            <Field label="Estoque inicial" error={errors.initialStock?.message}>
              <Input type="number" min={0} inputMode="numeric" {...form.register('initialStock', { valueAsNumber: true })} />
            </Field>
          )}
          {!isService && (
            <section aria-labelledby={fiscalHeadingId} className="grid grid-cols-1 gap-4 sm:col-span-2 sm:grid-cols-2">
              <div className="flex flex-col gap-0.5 sm:col-span-2">
                <h3 id={fiscalHeadingId} className="text-sm font-medium">
                  Nota fiscal
                </h3>
                <p className="text-xs text-muted">O contador informa esses códigos. Com a emissão de NFC-e ligada, a venda só sai se NCM, CFOP, unidade, origem e CSOSN estiverem preenchidos.</p>
              </div>
              <Field label="NCM" error={errors.ncm?.message} hint="8 dígitos">
                <Input inputMode="numeric" {...form.register('ncm')} />
              </Field>
              <Field label="CEST" error={errors.cest?.message} hint="7 dígitos, só se o produto tiver">
                <Input inputMode="numeric" {...form.register('cest')} />
              </Field>
              <Field label="GTIN" error={errors.gtin?.message} hint="Números embaixo do código de barras da embalagem. Vazio se não tiver.">
                <Input inputMode="numeric" {...form.register('gtin')} />
              </Field>
              <Field label="Origem da mercadoria" error={errors.goodsOrigin?.message}>
                <NativeSelect {...form.register('goodsOrigin')}>
                  <option value="">Não informada</option>
                  {GOODS_ORIGIN_CODES.map((code) => (
                    <option key={code} value={String(code)}>
                      {code} – {GOODS_ORIGIN_LABELS[code]}
                    </option>
                  ))}
                </NativeSelect>
              </Field>
              <Field label="CFOP" error={errors.cfop?.message} hint="4 dígitos, informado pelo contador.">
                <Input inputMode="numeric" maxLength={4} {...form.register('cfop')} />
              </Field>
              <Field label="Unidade" error={errors.unit?.message} hint="Como sai na nota: UN, PC, KIT...">
                <Input maxLength={6} className="uppercase" {...form.register('unit')} />
              </Field>
              <Field label="CSOSN" error={errors.csosn?.message} hint="Para empresa do Simples Nacional" className="sm:col-span-2">
                <NativeSelect {...form.register('csosn')}>
                  <option value="">Não informado</option>
                  {CSOSN_CODES.map((code) => (
                    <option key={code} value={code}>
                      {code} – {CSOSN_LABELS[code]}
                    </option>
                  ))}
                </NativeSelect>
              </Field>
            </section>
          )}
          {!isService && (
            <section aria-labelledby={pafHeadingId} className="grid grid-cols-1 gap-4 sm:col-span-2 sm:grid-cols-2">
              <div className="flex flex-col gap-0.5 sm:col-span-2">
                <h3 id={pafHeadingId} className="text-sm font-medium">
                  Menu Fiscal (PAF-NFC-e)
                </h3>
                <p className="text-xs text-muted">
                  Campos da tabela de mercadorias dos Registros do PAF. O arquivo só é gerado com todos preenchidos. O contador informa.
                  {product ? ` Código do produto no PAF e na nota: ${product.code}.` : ' O código numérico do produto é criado ao salvar.'}
                </p>
              </div>
              <Field label="Produção" error={errors.ippt?.message} hint="Própria ou de terceiros (IPPT)">
                <NativeSelect {...form.register('ippt')}>
                  <option value="">Não informada</option>
                  {PAF_PRODUCTION_INDICATORS.map((code) => (
                    <option key={code} value={code}>
                      {PAF_PRODUCTION_LABELS[code]}
                    </option>
                  ))}
                </NativeSelect>
              </Field>
              <Field label="CST do ICMS" error={errors.icmsCst?.message} hint="2 dígitos">
                <Input inputMode="numeric" maxLength={2} {...form.register('icmsCst')} />
              </Field>
              <Field label="Alíquota do ICMS" error={errors.icmsRate?.message} hint={RATE_HINT}>
                <Input inputMode="decimal" {...form.register('icmsRate', { validate: validRate })} />
              </Field>
              <Field label="CST do IBS/CBS" error={errors.ibsCbsCst?.message} hint="3 dígitos">
                <Input inputMode="numeric" maxLength={3} {...form.register('ibsCbsCst')} />
              </Field>
              <Field label="Classificação tributária (cClassTrib)" error={errors.ibsCbsClass?.message} hint="6 dígitos">
                <Input inputMode="numeric" maxLength={6} {...form.register('ibsCbsClass')} />
              </Field>
              <Field label="Alíquota do IBS estadual" error={errors.ibsStateRate?.message} hint={RATE_HINT}>
                <Input inputMode="decimal" {...form.register('ibsStateRate', { validate: validRate })} />
              </Field>
              <Field label="Alíquota do IBS municipal" error={errors.ibsCityRate?.message} hint={RATE_HINT}>
                <Input inputMode="decimal" {...form.register('ibsCityRate', { validate: validRate })} />
              </Field>
            </section>
          )}
          {!isService && (
            <div className="flex items-center gap-3 sm:col-span-2">
              {photoUrl ? (
                <img src={photoUrl} alt="" className="size-16 rounded-md border border-border object-cover" />
              ) : (
                <div className="flex size-16 items-center justify-center rounded-md border border-dashed border-border text-muted">
                  <ImagePlus className="size-5" />
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="secondary" loading={uploading} onClick={() => fileRef.current?.click()}>
                  {photoUrl ? 'Trocar foto' : 'Adicionar foto'}
                </Button>
                {photoUrl && (
                  <Button size="sm" variant="ghost" onClick={() => form.setValue('photoUrl', '', { shouldDirty: true })}>
                    <Trash2 /> Remover
                  </Button>
                )}
              </div>
              <input
                ref={fileRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="hidden"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void upload(file);
                  event.target.value = '';
                }}
              />
            </div>
          )}
          <div className="flex flex-col gap-3 rounded-md border border-border p-3 sm:col-span-2">
            {!isService && (
              <Controller
                control={form.control}
                name="tracksStock"
                render={({ field }) => (
                  <SwitchField label="Controla estoque" description="Desligue para itens sob encomenda" checked={field.value} onCheckedChange={field.onChange} />
                )}
              />
            )}
            <Controller
              control={form.control}
              name="active"
              render={({ field }) => (
                <SwitchField label="Ativo" description="Itens inativos não aparecem no PDV nem na OS" checked={field.value} onCheckedChange={field.onChange} />
              )}
            />
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
