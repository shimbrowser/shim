// The pieces the popup, the settings page and the attach card are built from,
// drawn as the Shim browser draws its Settings: a block with its small-caps
// heading, a card of rows, a row with its icon well, label, description and
// control; a site's icon; the highlighted callout a section leads with when
// something needs the person.

import { useState, type ComponentProps, type ReactNode } from 'react';
import { Icon, type IconName } from './icons';
import { cn } from './lib/cn';

/** The extension's mark, from its own toolbar icon. */
export function Logo({ className }: { className?: string }) {
  return <img className={cn('size-5', className)} src="icons/icon-32.png" alt="" />;
}

/**
 * A site's icon: Chrome's cached favicon for it, or its first letter on a tile
 * when Chrome has none. `size` is the side in px (16, 20, 28 or 36).
 */
export function SiteIcon({ host, size = 16, className }: { host: string; size?: 16 | 20 | 28 | 36; className?: string }) {
  const [failed, setFailed] = useState(false);
  const box = { 16: 'size-4 text-2xs rounded-xs', 20: 'size-5 text-xs rounded-xs', 28: 'size-7 text-lg rounded-sm', 36: 'size-9 text-xl rounded-sm' }[size];
  const bare = host.replace(/^\*\./, '').replace(/^www\./, '');
  if (!failed && bare) {
    const src = `${chrome.runtime.getURL('/_favicon/')}?pageUrl=${encodeURIComponent(`https://${bare}/`)}&size=${size > 16 ? 32 : 16}`;
    return <img src={src} alt="" className={cn(box, 'flex-none object-contain', className)} onError={() => { setFailed(true); }} />;
  }
  return (
    <span aria-hidden="true" className={cn(box, 'grid flex-none place-items-center bg-surface-sunken font-semibold uppercase text-text-soft', className)}>
      {(bare[0] ?? '?').toUpperCase()}
    </span>
  );
}

/** A titled block of a section: the small-caps heading with its icon, then its content (usually one card). */
export function SettingsBlock({ title, icon, actions, className, children, ...props }: Omit<ComponentProps<'section'>, 'title'> & { title: ReactNode; icon?: IconName; actions?: ReactNode }) {
  return (
    <section className={cn('mb-6', className)} {...props}>
      <div className="mx-1 mb-2 flex items-center gap-1.5 text-text-soft">
        {icon && <span className="grid"><Icon name={icon} size={13} /></span>}
        <h2 className="section-label m-0 min-w-0 flex-1">{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}

/** The bordered box a block's rows sit in, a hairline between each. */
export function SettingsCard({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('overflow-hidden rounded-md border border-border bg-surface-raised', className)} {...props} />;
}

export function RowIcon({ name, className }: { name: IconName; className?: string }) {
  return <span className={cn('grid size-8 flex-none place-items-center rounded-sm bg-surface-sunken text-text-soft', className)}><Icon name={name} size={16} /></span>;
}

export interface SettingsRowProps {
  icon?: IconName;
  /** In place of the icon well (a site's icon). */
  lead?: ReactNode;
  label: ReactNode;
  description?: ReactNode;
  /** The control at the right: a switch, a select, a button. */
  control?: ReactNode;
  /** More under the label line: buttons, a status, a form. */
  children?: ReactNode;
  className?: string;
  id?: string;
}

/** One setting: the icon well, what it is and does, and its control. Rows after the first get a hairline above. */
export function SettingsRow({ icon, lead, label, description, control, children, className, id }: SettingsRowProps) {
  return (
    <div id={id} className={cn('flex gap-3 border-t border-border-soft px-3.5 py-3 first:border-t-0', className)}>
      {lead ?? (icon && <RowIcon name={icon} />)}
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex min-h-8 items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-md font-medium text-text">{label}</div>
            {description && <div className="text-sm text-text-soft">{description}</div>}
          </div>
          {control}
        </div>
        {children}
      </div>
    </div>
  );
}

/**
 * The highlighted box a section or the popup leads with when something waits
 * on the person: an icon, a bold line, what it means, and its actions.
 */
export function Callout({ icon, title, children, actions, tone = 'highlight', className, id }: {
  icon: IconName;
  title: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  tone?: 'highlight' | 'danger';
  className?: string;
  id?: string;
}) {
  return (
    <div id={id} role="status" className={cn('flex items-start gap-3 rounded-md px-3.5 py-3', tone === 'danger' ? 'bg-danger-soft' : 'bg-highlight-soft', className)}>
      <span className={cn('grid pt-px', tone === 'danger' ? 'text-danger' : 'text-highlight-deep')}><Icon name={icon} size={16} /></span>
      <div className="min-w-0 flex-1">
        <div className={cn('text-md font-semibold', tone === 'danger' ? 'text-danger' : 'text-highlight-deep')}>{title}</div>
        {children && <div className="mt-0.5 text-sm text-text">{children}</div>}
        {actions && <div className="mt-2.5 flex flex-wrap gap-2">{actions}</div>}
      </div>
    </div>
  );
}

/** A small line under a control: what went wrong, in the worker's own words. */
export function ErrorLine({ error, className }: { error: string | null; className?: string }) {
  if (!error) return null;
  return <div role="alert" className={cn('text-sm text-danger', className)}>{error}</div>;
}

/** The status word beside a value: "Not set", "Saved · approved". */
export function StatusText({ tone, children }: { tone: 'ok' | 'warn' | 'muted'; children: ReactNode }) {
  return <span className={cn('text-sm', tone === 'ok' ? 'text-success-deep' : tone === 'warn' ? 'text-highlight-deep' : 'text-text-faint')}>{children}</span>;
}
