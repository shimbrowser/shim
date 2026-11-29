// Joins class names and lets a later Tailwind utility win over an earlier one
// that sets the same property (a component's default padding, a caller's
// override), as shadcn/ui components expect.
import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
