import { Check } from 'lucide-react';
import { Checkbox as CheckboxPrimitive, Switch as SwitchPrimitive } from 'radix-ui';
import { useId, type ReactNode } from 'react';
import { cn } from '@/lib/utils.ts';

export function Checkbox({ className, ...props }: React.ComponentProps<typeof CheckboxPrimitive.Root>) {
  return (
    <CheckboxPrimitive.Root
      className={cn(
        'peer flex size-5 shrink-0 items-center justify-center rounded-[5px] border border-border-input bg-surface transition-colors hover:border-muted data-[state=checked]:border-primary-solid data-[state=checked]:bg-primary-solid disabled:opacity-50',
        className,
      )}
      {...props}
    >
      <CheckboxPrimitive.Indicator>
        <Check className="size-3.5 text-white" strokeWidth={3} />
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  );
}

export function CheckboxField({ label, description, ...props }: React.ComponentProps<typeof CheckboxPrimitive.Root> & { label: ReactNode; description?: ReactNode }) {
  const id = useId();
  return (
    <div className="flex items-start gap-3">
      <Checkbox id={id} className="mt-0.5" {...props} />
      <label htmlFor={id} className="cursor-pointer text-sm leading-snug">
        {label}
        {description && <span className="block text-xs text-muted">{description}</span>}
      </label>
    </div>
  );
}

export function Switch({ className, ...props }: React.ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root
      className={cn(
        'group relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border border-border-input bg-surface-2 transition-colors hover:border-muted data-[state=checked]:border-primary-solid data-[state=checked]:bg-primary-solid data-[state=checked]:hover:border-primary-solid-hover data-[state=checked]:hover:bg-primary-solid-hover disabled:opacity-50',
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb className="block size-4.5 translate-x-0.5 rounded-full bg-border-input transition-[translate,background-color] group-hover:bg-muted data-[state=checked]:translate-x-[22px] data-[state=checked]:bg-white data-[state=checked]:shadow-raised data-[state=checked]:group-hover:bg-white" />
    </SwitchPrimitive.Root>
  );
}

export function SwitchField({ label, description, ...props }: React.ComponentProps<typeof SwitchPrimitive.Root> & { label: ReactNode; description?: ReactNode }) {
  const id = useId();
  return (
    <div className="flex items-center justify-between gap-4">
      <label htmlFor={id} className="cursor-pointer text-sm">
        {label}
        {description && <span className="block text-xs text-muted">{description}</span>}
      </label>
      <Switch id={id} {...props} />
    </div>
  );
}

export function Segmented<T extends string>({
  value,
  onChange,
  options,
  label,
  className,
}: {
  value: T;
  onChange(value: T): void;
  options: readonly { value: T; label: ReactNode }[];
  label: string;
  className?: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} className={cn('inline-flex gap-0.5 rounded-lg border border-border bg-surface-3 p-0.5', className)}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          onClick={() => onChange(option.value)}
          className={cn(
            'rounded-md px-3 py-1.5 text-sm font-medium whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-primary',
            value === option.value ? 'bg-surface text-primary-text shadow-raised' : 'text-muted hover:bg-surface-hover hover:text-text',
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
