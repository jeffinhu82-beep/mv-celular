import { STORE_TIME_ZONE } from '@loja/shared';
import { ChartColumn, Table2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '@/lib/utils.ts';

const compactMoney = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL', notation: 'compact', maximumFractionDigits: 1 });

export const weekdayDate = new Intl.DateTimeFormat('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit', timeZone: STORE_TIME_ZONE });
export const AXIS_TICK = { fill: 'var(--text-muted)', fontSize: 12 };
export const AXIS_LINE = { stroke: 'var(--border-strong)' };
export const GRID_STROKE = 'var(--border)';
export const HOVER_CURSOR = { fill: 'var(--surface-hover)', stroke: 'none' };

export function moneyTick(cents: number) {
  return compactMoney.format(cents / 100).replace(/\s/g, '\u00a0').replace('-', '\u2212');
}

export function moneyAxis(maxCents: number, minCents = 0) {
  const top = Math.max(maxCents, 100) / 100;
  const bottom = Math.max(-minCents, 0) / 100;
  const base = 10 ** Math.floor(Math.log10((top + bottom) / 5));
  const step = [1, 2, 2.5, 5, 10].map((factor) => factor * base).find((candidate) => Math.ceil(top / candidate) + Math.ceil(bottom / candidate) <= 5) ?? base * 10;
  const below = Math.ceil(bottom / step);
  const above = Math.max(1, Math.ceil(top / step));
  const ticks = Array.from({ length: below + above + 1 }, (_, index) => Math.round((index - below) * step * 100) || 0);
  return { domain: [ticks[0]!, ticks[ticks.length - 1]!] as [number, number], ticks };
}

export function ChartTooltipFrame({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <div className="min-w-44 rounded-md border border-border bg-surface px-3 py-2 text-xs shadow-md">
      <p className="mb-1.5 text-muted">{title}</p>
      <div className="space-y-1">{children}</div>
    </div>
  );
}

export function TooltipValue({ color, value, label }: { color?: string; value: ReactNode; label: ReactNode }) {
  return (
    <p className="flex items-center gap-2">
      <span className={cn('h-0.5 w-3 shrink-0 rounded-full', color)} aria-hidden />
      <span className="num text-sm font-semibold text-text">{value}</span>
      <span className="text-muted">{label}</span>
    </p>
  );
}

export function TooltipNote({ children }: { children: ReactNode }) {
  return <p className="pl-5 text-muted">{children}</p>;
}

export function LegendItem({ swatch, children }: { swatch: string; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-muted">
      <span className={cn('size-2.5 shrink-0 rounded-[3px]', swatch)} aria-hidden />
      {children}
    </span>
  );
}

export function ViewToggle({ table, onChange }: { table: boolean; onChange: (table: boolean) => void }) {
  const Icon = table ? ChartColumn : Table2;
  return (
    <button
      type="button"
      onClick={() => onChange(!table)}
      className="inline-flex items-center gap-1 rounded-sm text-xs font-medium text-muted transition-colors hover:text-text focus-visible:text-text"
    >
      <Icon className="size-3.5" aria-hidden />
      {table ? 'Ver gráfico' : 'Ver tabela'}
    </button>
  );
}
