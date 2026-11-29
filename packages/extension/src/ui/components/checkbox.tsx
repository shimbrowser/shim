// A checkbox: a 16px box with the small-mark corner, outlined in the strong
// border colour when empty, filled with the accent when checked (a tick) or
// mixed (a bar). Radix supplies the
// role, Space to toggle and the "checked" | "indeterminate" states. The mark
// follows the state the box is actually in, controlled or not, so an
// uncontrolled `defaultChecked="indeterminate"` draws the bar until it's toggled.
import * as CheckboxPrimitive from '@radix-ui/react-checkbox';
import { useState, type ComponentProps } from 'react';
import { CheckIcon } from '../icons';
import { cn } from '../lib/cn';

export function Checkbox({ className, checked, defaultChecked, onCheckedChange, ...props }: Omit<ComponentProps<typeof CheckboxPrimitive.Root>, 'asChild'>) {
  const [own, setOwn] = useState(defaultChecked ?? false);
  const state = checked ?? own;
  return (
    <CheckboxPrimitive.Root
      className={cn(
        'grid size-4 shrink-0 cursor-pointer place-items-center rounded-xs border border-border-strong bg-surface-raised p-0 text-on-accent focus-ring is-checked:border-accent is-checked:bg-accent is-indeterminate:border-accent is-indeterminate:bg-accent disabled:cursor-default disabled:opacity-40',
        className,
      )}
      checked={state}
      onCheckedChange={(next) => { if (checked === undefined) setOwn(next); onCheckedChange?.(next); }}
      {...props}
    >
      <CheckboxPrimitive.Indicator className="grid place-items-center">
        {state === 'indeterminate' ? <span className="h-0.5 w-2 rounded-full bg-on-accent" /> : <CheckIcon size={10} />}
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  );
}
