// A small tag: `shape` picks the corner (a pill, or a 4px-corner chip), `tone`
// the colours. It sets no line height, so it takes its row's and never grows
// the line. The solid tones take the raised surface as their label, so it
// flips with a dark theme's lighter fills; the count tones are the toolbar's.
import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps } from 'react';
import { cn } from '../lib/cn';

export const badgeVariants = cva('inline-flex items-center gap-1 whitespace-nowrap px-2 font-ui fs-xs-inline font-medium', {
  variants: {
    shape: { pill: 'rounded-full', chip: 'rounded-xs px-1.5' },
    tone: {
      neutral: 'bg-surface-sunken text-text-soft',
      accent: 'bg-accent-soft text-text',
      success: 'bg-success-soft text-success-deep',
      danger: 'bg-danger-soft text-danger',
      highlight: 'bg-highlight text-highlight-deep',
      solid: 'bg-accent text-on-accent',
      'solid-danger': 'bg-danger text-surface-raised',
      'solid-success': 'bg-success-deep text-surface-raised',
      'count-danger': 'bg-badge-danger text-on-badge',
      'count-success': 'bg-badge-success text-on-badge',
    },
  },
  defaultVariants: { shape: 'pill', tone: 'neutral' },
});

export interface BadgeProps extends ComponentProps<'span'>, VariantProps<typeof badgeVariants> {}

export function Badge({ className, shape, tone, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ shape, tone }), className)} {...props} />;
}

/** A badge by its other name: the pill shape is the default. */
export const Pill = Badge;
