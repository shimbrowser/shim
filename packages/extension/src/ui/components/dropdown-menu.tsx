// A menu opened from a button, after shadcn/ui's. Radix supplies the menu
// behavior: arrow keys, type-ahead, Home/End, Enter/Space to pick, Escape to
// close and focus back on the trigger. The menu is capped at the room Radix
// measures to the view's edge and scrolls inside it, so every item stays reachable. Content renders through a portal into
// this same document; each chrome surface is its own WebContentsView, so a
// menu is clipped at its view's edge (fine for the menus the surfaces use, which
// open inside their own bounds).
import * as MenuPrimitive from '@radix-ui/react-dropdown-menu';
import type { ComponentProps } from 'react';
import { CheckIcon } from '../icons';
import { cn } from '../lib/cn';

export const DropdownMenu = MenuPrimitive.Root;
export const DropdownMenuTrigger = MenuPrimitive.Trigger;
export const DropdownMenuGroup = MenuPrimitive.Group;
export const DropdownMenuRadioGroup = MenuPrimitive.RadioGroup;

const ITEM = 'flex h-8 cursor-pointer items-center gap-2 rounded-sm px-2.5 font-ui text-md text-text outline-none select-none is-highlighted:bg-accent-soft is-disabled:pointer-events-none is-disabled:opacity-40';

export function DropdownMenuContent({ className, sideOffset = 4, ...props }: ComponentProps<typeof MenuPrimitive.Content>) {
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Content
        sideOffset={sideOffset}
        className={cn('z-50 max-h-menu min-w-44 overflow-y-auto rounded-md border border-border bg-surface-raised p-1 text-text shadow-popover', className)}
        {...props}
      />
    </MenuPrimitive.Portal>
  );
}

export function DropdownMenuItem({ className, danger = false, ...props }: ComponentProps<typeof MenuPrimitive.Item> & { danger?: boolean }) {
  return <MenuPrimitive.Item className={cn(ITEM, danger && 'text-danger is-highlighted:bg-danger-soft', className)} {...props} />;
}

export function DropdownMenuCheckboxItem({ className, children, ...props }: Omit<ComponentProps<typeof MenuPrimitive.CheckboxItem>, 'asChild'>) {
  return (
    <MenuPrimitive.CheckboxItem className={cn(ITEM, 'relative pl-7', className)} {...props}>
      <span className="absolute left-2.5 grid size-3 place-items-center">
        <MenuPrimitive.ItemIndicator><CheckIcon size={10} /></MenuPrimitive.ItemIndicator>
      </span>
      {children}
    </MenuPrimitive.CheckboxItem>
  );
}

export function DropdownMenuRadioItem({ className, children, ...props }: Omit<ComponentProps<typeof MenuPrimitive.RadioItem>, 'asChild'>) {
  return (
    <MenuPrimitive.RadioItem className={cn(ITEM, 'relative pl-7', className)} {...props}>
      <span className="absolute left-2.5 grid size-3 place-items-center">
        <MenuPrimitive.ItemIndicator><CheckIcon size={10} /></MenuPrimitive.ItemIndicator>
      </span>
      {children}
    </MenuPrimitive.RadioItem>
  );
}

export function DropdownMenuLabel({ className, ...props }: ComponentProps<typeof MenuPrimitive.Label>) {
  return <MenuPrimitive.Label className={cn('menu-label px-2.5 pb-1 pt-2', className)} {...props} />;
}

export function DropdownMenuSeparator({ className, ...props }: ComponentProps<typeof MenuPrimitive.Separator>) {
  return <MenuPrimitive.Separator className={cn('-mx-1 my-1 h-px bg-border-soft', className)} {...props} />;
}
