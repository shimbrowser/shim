// A busy indicator: a quarter-arc that turns. Under reduced motion it holds
// still and pulses softly instead, so "working" still reads.
import type { ComponentProps } from 'react';
import { cn } from '../lib/cn';

export interface SpinnerProps extends Omit<ComponentProps<'svg'>, 'children'> {
  size?: number;
  /** What is happening, for assistive technology; the spinner is silent without it. */
  label?: string;
}

export function Spinner({ size = 14, label, className, ...props }: SpinnerProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.5}
      strokeLinecap="round"
      role={label ? 'status' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={cn('animate-spin text-text-faint motion-reduce:animate-pulse-soft', className)}
      {...props}
    >
      <circle cx={12} cy={12} r={9} className="opacity-25" />
      <path d="M21 12a9 9 0 0 0-9-9" />
    </svg>
  );
}
