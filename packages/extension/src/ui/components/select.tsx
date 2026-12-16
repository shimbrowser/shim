// A single-choice dropdown, after shadcn/ui's, in the shared field look. Use it when the choices are a short fixed set; a long or searchable
// list is the Combobox. Radix supplies the behavior: Enter/Space/arrow opens,
// arrows and type-ahead move, Enter picks, Escape closes. The list renders
// through a portal into this same document, so it is clipped at its surface's
// edge (each chrome surface is its own WebContentsView).
import * as SelectPrimitive from '@radix-ui/react-select';
import { useRef, useState, type ComponentProps, type SyntheticEvent } from 'react';
import { CheckIcon, ChevronIcon } from '../icons';
import { cn } from '../lib/cn';

export const Select = SelectPrimitive.Root;
export const SelectGroup = SelectPrimitive.Group;
export const SelectValue = SelectPrimitive.Value;

export function SelectTrigger({ className, children, ...props }: Omit<ComponentProps<typeof SelectPrimitive.Trigger>, 'asChild'>) {
  return (
    <SelectPrimitive.Trigger
      className={cn(
        'flex h-8 w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-md border border-border bg-surface-raised px-3 pr-2.5 text-left font-ui text-md text-text focus-visible:border-accent focus-visible:shadow-glow focus-visible:outline-none is-open:border-accent is-open:shadow-glow disabled:cursor-default disabled:opacity-50',
        className,
      )}
      {...props}
    >
      <span className="min-w-0 flex-1 truncate">{children}</span>
      <SelectPrimitive.Icon asChild><ChevronIcon className="shrink-0 text-text-soft" /></SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  );
}

export function SelectContent({ className, children, position = 'popper', sideOffset = 4, ...props }: Omit<ComponentProps<typeof SelectPrimitive.Content>, 'asChild'>) {
  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Content
        position={position}
        sideOffset={sideOffset}
        className={cn('z-50 max-h-select min-w-select-trigger overflow-hidden rounded-md border border-border bg-surface-raised text-text shadow-popover', className)}
        {...props}
      >
        <SelectPrimitive.Viewport className="min-h-0 p-1">{children}</SelectPrimitive.Viewport>
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  );
}

export function SelectItem({ className, children, ...props }: Omit<ComponentProps<typeof SelectPrimitive.Item>, 'asChild'>) {
  return (
    <SelectPrimitive.Item
      className={cn('relative flex h-8 cursor-pointer items-center rounded-sm pl-7 pr-2.5 font-ui text-md text-text outline-none select-none is-highlighted:bg-accent-soft is-disabled:pointer-events-none is-disabled:opacity-40', className)}
      {...props}
    >
      <span className="absolute left-2.5 grid size-3 place-items-center">
        <SelectPrimitive.ItemIndicator><CheckIcon size={10} /></SelectPrimitive.ItemIndicator>
      </span>
      {/* The row's width, so an item can push something (a badge) to its far end. Radix drops ItemText's own
          className, so a wrapper carries it. */}
      <span className="min-w-0 flex-1"><SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText></span>
    </SelectPrimitive.Item>
  );
}

export function SelectLabel({ className, ...props }: ComponentProps<typeof SelectPrimitive.Label>) {
  return <SelectPrimitive.Label className={cn('menu-label px-2.5 pb-1 pt-2', className)} {...props} />;
}

export function SelectSeparator({ className, ...props }: ComponentProps<typeof SelectPrimitive.Separator>) {
  return <SelectPrimitive.Separator className={cn('-mx-1 my-1 h-px bg-border-soft', className)} {...props} />;
}

// A labelled, controlled Select for flat lists. Prefix every choice because
// Radix reserves '' for the placeholder, while filters use it for All or None.
export function SelectField({ id, label, className, value, options, disabled, placeholder, onValueChange, onReselect }: {
  id?: string;
  label: string;
  className?: string;
  value: string | null;
  options: readonly { value: string; label: string }[];
  disabled?: boolean;
  placeholder?: string;
  onValueChange(value: string): void;
  onReselect?(): void;
}) {
  // Radix only reports changed values. A retry of the current profile counts
  // only if Radix accepts the gesture and closes the menu during that event.
  // A prevented opening pointer-up or a space in type-ahead keeps it open.
  const [open, setOpen] = useState(false);
  const pendingReselect = useRef(false);
  function markReselect(event: SyntheticEvent): void {
    if (event.defaultPrevented) return;
    pendingReselect.current = true;
    queueMicrotask(() => { pendingReselect.current = false; });
  }
  const selected = options.find((option) => option.value === value);
  return (
    <Select
      disabled={disabled}
      value={selected ? ':' + selected.value : ''}
      onValueChange={(next) => { onValueChange(next.slice(1)); }}
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (!nextOpen && pendingReselect.current) onReselect?.();
        pendingReselect.current = false;
      }}
    >
      <SelectTrigger id={id} aria-label={label} className={className}>
        <SelectValue placeholder={placeholder}>{selected?.label}</SelectValue>
      </SelectTrigger>
      <SelectContent collisionPadding={6} className="max-w-screen">
        {options.map((option) => (
          <SelectItem
            className="h-auto min-h-8 py-1 wrap-anywhere"
            key={option.value}
            value={':' + option.value}
            {...(option === selected && onReselect ? {
              onPointerUp: markReselect,
              onClick: markReselect,
              onKeyDown: (event) => { if (event.key === 'Enter' || event.key === ' ') markReselect(event); },
            } : {})}
          >{option.label}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
