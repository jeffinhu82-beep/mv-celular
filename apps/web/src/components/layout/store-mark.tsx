import { cn, storeInitial } from '@/lib/utils.ts';

export function StoreMark({ name, logoUrl, tone = 'solid', className }: { name?: string | null | undefined; logoUrl?: string | null | undefined; tone?: 'solid' | 'inverse'; className?: string }) {
  if (logoUrl) return <img src={logoUrl} alt="" className={cn('size-8 shrink-0 rounded-lg bg-surface object-contain', className)} />;
  return (
    <span
      aria-hidden
      className={cn(
        'flex size-8 shrink-0 items-center justify-center rounded-lg text-sm font-bold select-none',
        tone === 'solid' ? 'bg-primary-solid text-white' : 'bg-surface text-primary-text',
        className,
      )}
    >
      {storeInitial(name)}
    </span>
  );
}
