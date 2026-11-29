// The on/off toggle: a 32×18 pill that slides its white thumb. Off is the
// strong border colour, on is always green (--switch-on) whatever the accent.
// Radix supplies role="switch", aria-checked, Space to toggle and the form value.
import * as SwitchPrimitive from '@radix-ui/react-switch';
import type { ComponentProps } from 'react';
import { cn } from '../lib/cn';

export function Switch({ className, thumbClassName, ...props }: Omit<ComponentProps<typeof SwitchPrimitive.Root>, 'asChild'> & { thumbClassName?: string }) {
  return (
    <SwitchPrimitive.Root
      className={cn(
        'relative h-4.5 w-8 shrink-0 cursor-pointer rounded-full border-0 bg-border-strong p-0 transition-colors duration-150 focus-ring is-checked:bg-switch-on disabled:cursor-default disabled:opacity-40',
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb className={cn('pointer-events-none block size-3.5 translate-x-0.5 rounded-full bg-knob shadow-soft transition-transform duration-150 is-checked:translate-x-4', thumbClassName)} />
    </SwitchPrimitive.Root>
  );
}
