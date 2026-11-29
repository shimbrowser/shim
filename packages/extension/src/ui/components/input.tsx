// Text fields, after shadcn/ui's: the shared field look (a raised 32px box with
// the 10px corner, the accent border and focus glow on :focus, because a text
// field is always reached to type in). `pill` is the fully rounded form.
import { cva, type VariantProps } from 'class-variance-authority';
import { useCallback, useEffect, useLayoutEffect, useRef, type ComponentProps, type Ref } from 'react';
import { cn } from '../lib/cn';

export const inputVariants = cva(
  'h-8 min-w-0 border border-border bg-surface-raised px-3 font-ui text-md text-text transition-shadow duration-100 placeholder:text-text-faint focus:border-accent focus:shadow-glow focus:outline-none disabled:cursor-default disabled:opacity-50',
  {
    variants: { pill: { true: 'rounded-full px-4', false: 'rounded-md' } },
    defaultVariants: { pill: false },
  },
);

export interface InputProps extends Omit<ComponentProps<'input'>, 'size'>, VariantProps<typeof inputVariants> {}

export function Input({ className, pill, type = 'text', ...props }: InputProps) {
  return <input type={type} className={cn(inputVariants({ pill }), className)} {...props} />;
}

export interface TextareaProps extends ComponentProps<'textarea'> {
  /** Grows with its content instead of scrolling; `rows` stays the minimum. */
  autoGrow?: boolean;
}

/** The caller's ref, applied to `node`; a function ref's cleanup (React 19) is returned. */
function assign<T>(ref: Ref<T> | undefined, node: T | null): (() => void) | void {
  if (typeof ref === 'function') return ref(node);
  if (ref) ref.current = node;
  return undefined;
}

export function Textarea({ className, autoGrow = false, ref, value, onChange, ...props }: TextareaProps) {
  const own = useRef<HTMLTextAreaElement | null>(null);
  const width = useRef(0);
  // One stable callback, so a rerender leaves the attachment alone and the caller's
  // ref cleanup (or its null call) runs once, on unmount or when the ref prop changes.
  const attach = useCallback((node: HTMLTextAreaElement | null) => {
    own.current = node;
    const cleanup = assign(ref, node);
    return () => {
      own.current = null;
      if (typeof cleanup === 'function') cleanup();
      else assign(ref, null);
    };
  }, [ref]);
  const fit = useCallback(() => {
    const el = own.current;
    if (!autoGrow || !el) return;
    el.style.height = 'auto';
    // scrollHeight is the padding box; the border-box height adds the borders back.
    if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
    width.current = el.clientWidth;
  }, [autoGrow]);
  // A controlled value changes without an input event, so refit after every commit it touches.
  useLayoutEffect(fit, [fit, value]);
  // The same text wraps differently when the field's width changes (a resized sidebar).
  useEffect(() => {
    const el = own.current;
    if (!autoGrow || !el || typeof ResizeObserver === 'undefined') return undefined;
    const watch = new ResizeObserver(() => { if (el.clientWidth !== width.current) fit(); });
    watch.observe(el);
    return () => { watch.disconnect(); };
  }, [autoGrow, fit]);
  // A native form reset restores the value without an input event or a prop change.
  useEffect(() => {
    const form = own.current?.form;
    if (!autoGrow || !form) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The reset event fires before the values are restored, so refit after it.
    const refit = (): void => { timer = setTimeout(fit, 0); };
    form.addEventListener('reset', refit);
    return () => { form.removeEventListener('reset', refit); clearTimeout(timer); };
  }, [autoGrow, fit]);
  // Growing stops (or the field goes): the caller's own height applies again.
  const callerHeight = useRef(props.style?.height);
  callerHeight.current = props.style?.height;
  useEffect(() => {
    const el = own.current;
    if (!autoGrow) return undefined;
    return () => {
      const kept = callerHeight.current;
      if (el) el.style.height = kept === undefined ? '' : typeof kept === 'number' ? `${kept}px` : kept;
    };
  }, [autoGrow]);
  return (
    <textarea
      ref={attach}
      className={cn(inputVariants(), 'h-auto resize-y py-1.5', autoGrow && 'resize-none overflow-hidden', className)}
      value={value}
      // A controlled value is measured once React has settled it (the layout effect), never as proposed.
      onChange={(e) => { onChange?.(e); if (value === undefined) fit(); }}
      {...props}
    />
  );
}
