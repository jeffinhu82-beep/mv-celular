import { formatMoney, parseDayKey } from '@loja/shared';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { ChartPoint } from '@/lib/types.ts';
import { cn } from '@/lib/utils.ts';
import { AXIS_LINE, AXIS_TICK, ChartTooltipFrame, GRID_STROKE, HOVER_CURSOR, moneyAxis, moneyTick, TooltipValue, weekdayDate } from './chart-kit.tsx';

type Granularity = 'hour' | 'day';

interface ChartRow extends ChartPoint {
  tick: string;
  title: string;
}

function visiblePoints(points: ChartPoint[], granularity: Granularity): ChartPoint[] {
  if (granularity === 'day') return points;
  const active = points.flatMap((point, index) => (point.salesCents > 0 || point.receivedCents !== 0 ? [index] : []));
  const first = Math.min(8, active[0] ?? 8);
  const last = Math.max(18, active.at(-1) ?? 18);
  return points.slice(first, last + 1);
}

function toRows(points: ChartPoint[], granularity: Granularity): ChartRow[] {
  const sameMonth = new Set(points.map((point) => point.key.slice(0, 7))).size <= 1;
  return visiblePoints(points, granularity).map((point) => {
    if (granularity === 'hour') {
      const hour = Number(point.key);
      return { ...point, tick: `${hour}h`, title: `${hour}h às ${hour + 1}h` };
    }
    const [, month, day] = point.key.split('-');
    const weekday = weekdayDate.format(parseDayKey(point.key)).replace('.', '');
    return { ...point, tick: sameMonth ? day! : `${day}/${month}`, title: weekday.charAt(0).toUpperCase() + weekday.slice(1) };
  });
}

function salesLabel(count: number) {
  return count === 1 ? 'em 1 venda' : `em ${count} vendas`;
}

function ChartTooltip({ active, payload }: { active?: boolean; payload?: ReadonlyArray<{ payload?: ChartRow }> }) {
  const row = active ? payload?.[0]?.payload : undefined;
  if (!row) return null;
  return (
    <ChartTooltipFrame title={row.title}>
      <TooltipValue color="bg-chart-1" value={formatMoney(row.salesCents)} label={salesLabel(row.salesCount)} />
    </ChartTooltipFrame>
  );
}

export function SalesChart({ points, granularity, className }: { points: ChartPoint[]; granularity: Granularity; className?: string }) {
  const rows = toRows(points, granularity);
  const empty = rows.every((row) => row.salesCents === 0);
  const axis = moneyAxis(Math.max(...rows.map((row) => row.salesCents), 0));
  return (
    <div className="relative flex flex-1 flex-col">
      <div className={cn('h-52 sm:h-56', className ?? 'xl:h-auto xl:min-h-52 xl:flex-1', empty && 'opacity-40')} aria-hidden>
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={rows} margin={{ top: 8, right: 4, bottom: 0, left: 0 }} barCategoryGap="18%" accessibilityLayer={false}>
            <CartesianGrid vertical={false} stroke={GRID_STROKE} strokeWidth={1} />
            <XAxis dataKey="tick" axisLine={AXIS_LINE} tickLine={false} tick={AXIS_TICK} interval="preserveStartEnd" minTickGap={16} />
            <YAxis hide={empty} axisLine={false} tickLine={false} width={64} tick={AXIS_TICK} tickFormatter={moneyTick} domain={axis.domain} ticks={axis.ticks} interval={0} />
            <Tooltip cursor={HOVER_CURSOR} content={(props) => <ChartTooltip active={props.active} payload={props.payload as ReadonlyArray<{ payload?: ChartRow }>} />} isAnimationActive={false} />
            <Bar dataKey="salesCents" fill="var(--chart-1)" radius={[4, 4, 0, 0]} maxBarSize={24} isAnimationActive={false} />
          </BarChart>
        </ResponsiveContainer>
      </div>
      {empty && (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 px-4 text-center">
          <p className="text-sm font-medium">Nenhuma venda concluída no período.</p>
          <p className="text-xs text-muted">As vendas concluídas aparecem aqui, somadas por {granularity === 'hour' ? 'hora' : 'dia'}.</p>
        </div>
      )}
      <div className="sr-only">
        <table>
          <caption>Vendas por {granularity === 'hour' ? 'hora' : 'dia'}</caption>
          <thead>
            <tr>
              <th scope="col">{granularity === 'hour' ? 'Hora' : 'Dia'}</th>
              <th scope="col">Vendas</th>
              <th scope="col">Total vendido</th>
            </tr>
          </thead>
          <tbody>
            {rows
              .filter((row) => row.salesCount > 0)
              .map((row) => (
                <tr key={row.key}>
                  <td>{row.title}</td>
                  <td>{row.salesCount}</td>
                  <td>{formatMoney(row.salesCents)}</td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
