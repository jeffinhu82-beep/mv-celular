import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { api } from '@/lib/api.ts';
import { cn, storeInitial } from '@/lib/utils.ts';
import { StoreMark } from './store-mark.tsx';

export function usePublicStore() {
  return useQuery({ queryKey: ['public-store'], queryFn: () => api.get<{ name: string; logoUrl: string | null }>('/api/public/store'), staleTime: Infinity });
}

export function AuthFrame({ eyebrow, nameAs: NameTag = 'h1', children, footer }: { eyebrow?: ReactNode; nameAs?: 'h1' | 'p'; children: ReactNode; footer?: ReactNode }) {
  const store = usePublicStore();
  const name = store.isPending ? null : (store.data?.name ?? 'Loja e Assistência');
  return (
    <div className="flex min-h-full flex-col">
      <div className="relative flex flex-col justify-end overflow-hidden bg-primary-solid text-white sm:min-h-[46vh]">
        <span
          aria-hidden
          className="pointer-events-none absolute right-[max(-2rem,calc(50%_-_34rem))] -bottom-[0.24em] hidden text-[30rem] leading-none font-bold tracking-tighter text-white/[0.07] select-none md:block"
        >
          {name ? storeInitial(name) : ''}
        </span>
        <div className="relative mx-auto w-full max-w-sm px-4 pt-[max(2.5rem,env(safe-area-inset-top))] pb-24 sm:pb-28">
          {name ? (
            <StoreMark name={name} logoUrl={store.data?.logoUrl} tone="inverse" className="size-11 rounded-xl text-lg" />
          ) : (
            <span className="block size-11 rounded-xl bg-white/15" aria-hidden />
          )}
          {eyebrow && <p className="mt-6 text-sm font-medium text-white">{eyebrow}</p>}
          <NameTag className={cn('text-[1.75rem] leading-tight font-semibold tracking-tight text-balance sm:text-4xl', eyebrow ? 'mt-1' : 'mt-6')}>{name ?? '\u00a0'}</NameTag>
        </div>
      </div>
      <div className="relative mx-auto -mt-16 w-full max-w-sm px-4 pb-10 sm:-mt-20">
        <div className="rounded-xl border border-border bg-surface p-5 shadow-popover sm:p-6">{children}</div>
        {footer}
      </div>
    </div>
  );
}

export function greeting(hour: number): string {
  if (hour >= 5 && hour < 12) return 'Bom dia';
  if (hour >= 12 && hour < 18) return 'Boa tarde';
  return 'Boa noite';
}
