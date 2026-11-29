// The button, after shadcn/ui's: one component, variants for each weight the
// chrome uses, every colour and size from the tokens (ui/tailwind.css). Every
// text button is 32px tall (28px `sm`) with the 10px corner the fields share;
// `icon` and `icon-sm` make any variant a 32px or 28px square for a single
// icon (give it an aria-label). `magic` is ink with the iridescent rim, for the
// single most important action on a screen. `asChild` renders the variant's
// classes onto the single child instead (a link that looks like a button). It
// carries its own border and background reset, so it looks the same in a
// document without Tailwind's reset.
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import type { ButtonHTMLAttributes, Ref } from 'react';
import { cn } from '../lib/cn';

export const buttonVariants = cva(
  'inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 border-0 bg-transparent font-ui font-medium whitespace-nowrap select-none transition-colors duration-100 focus-ring disabled:cursor-default disabled:opacity-40',
  {
    variants: {
      variant: {
        primary: 'h-8 rounded-md bg-accent px-3.5 text-md text-on-accent hover:enabled:bg-accent-deep',
        magic: 'irid-rim relative h-8 rounded-md bg-accent px-4 text-md text-on-accent hover:enabled:bg-accent-deep',
        secondary: 'h-8 rounded-md border border-border bg-surface-raised px-3.5 text-md text-text hover:enabled:bg-hover',
        danger: 'h-8 rounded-md border border-border bg-surface-raised px-3.5 text-md text-danger hover:enabled:border-danger hover:enabled:bg-danger-soft',
        accent: 'h-8 rounded-md border border-accent bg-surface-raised px-3.5 text-md text-accent hover:enabled:bg-accent-soft',
        ghost: 'h-8 rounded-md px-3 text-md text-text-soft hover:enabled:bg-hover hover:enabled:text-text',
        link: 'p-0 text-md text-accent underline-offset-2 hover:enabled:underline',
        icon: 'grid size-8 place-items-center rounded-md p-0 text-text-soft hover:enabled:bg-hover hover:enabled:text-text',
      },
      size: {
        default: '',
        sm: '',
        icon: '',
        'icon-sm': '',
      },
    },
    compoundVariants: [
      { variant: ['primary', 'magic', 'secondary', 'accent', 'danger', 'ghost'], size: 'sm', className: 'h-7 px-3 text-sm' },
      { variant: 'link', size: 'sm', className: 'text-sm' },
      { variant: 'icon', size: ['sm', 'icon-sm'], className: 'size-7 text-md' },
      { variant: ['primary', 'magic', 'secondary', 'accent', 'danger', 'ghost'], size: 'icon', className: 'h-8 w-8 px-0' },
      { variant: ['primary', 'magic', 'secondary', 'accent', 'danger', 'ghost'], size: 'icon-sm', className: 'h-7 w-7 px-0' },
    ],
    defaultVariants: { variant: 'secondary', size: 'default' },
  },
);

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonVariants> {
  asChild?: boolean;
  ref?: Ref<HTMLButtonElement>;
}

export function Button({ className, variant, size, asChild = false, type, ...props }: ButtonProps) {
  const Comp = asChild ? Slot : 'button';
  return <Comp className={cn(buttonVariants({ variant, size }), className)} type={asChild ? undefined : (type ?? 'button')} {...props} />;
}
