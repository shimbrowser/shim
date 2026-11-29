// The settings page's frame, drawn as the Shim browser draws its Settings: the
// left nav (the mark, a search, the Shims group with the shim or the add flow
// open under All shims, then the Settings group) and the column a section
// shows in. While the search has words in it, the nav lists what it finds.

import { useState, type ReactNode } from 'react';
import type { ShimSummary } from '../messages';
import { Icon, type IconName } from '../ui/icons';
import { cn } from '../ui/lib/cn';
import { Logo, SiteIcon } from '../ui/parts';
import { searchShims } from '../ui/model';
import type { Route, SectionId } from './route';

const NAV_ITEM = 'flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-md border-0 bg-transparent px-2.5 text-left font-ui text-md text-text-soft transition-colors duration-100 hover:bg-hover hover:text-text focus-ring';
const NAV_CURRENT = 'bg-surface-raised font-semibold text-text ring-1 ring-border-soft hover:bg-surface-raised';

const SETTINGS: ReadonlyArray<{ id: SectionId; label: string; icon: IconName; words: string }> = [
  { id: 'vault', label: 'Secrets vault', icon: 'lock', words: 'secrets vault api key passphrase lock unlock approve' },
  { id: 'agents', label: 'Coding agents', icon: 'agent', words: 'coding agents claude code codex mcp sessions connect allowed sites' },
  { id: 'scripts', label: 'User scripts', icon: 'user-scripts', words: 'user scripts allow developer mode code handlers' },
  { id: 'about', label: 'About', icon: 'info', words: 'about version help source release notes' },
];

export function sectionLabel(id: SectionId): string {
  if (id === 'shims' || id === 'shim') return 'All shims';
  if (id === 'add') return 'Add a shim';
  return SETTINGS.find((s) => s.id === id)?.label ?? '';
}

export function sectionIcon(id: SectionId): IconName {
  if (id === 'shims' || id === 'shim') return 'shims';
  if (id === 'add') return 'plus';
  return SETTINGS.find((s) => s.id === id)?.icon ?? 'settings';
}

export function SettingsShell({ route, go, shims, vaultEnabled, children }: {
  route: Route;
  go: (route: Route) => void;
  shims: ShimSummary[] | null;
  vaultEnabled: boolean;
  children: ReactNode;
}) {
  const [query, setQuery] = useState('');
  const searching = query.trim() !== '';
  const settings = SETTINGS.filter((s) => s.id !== 'vault' || vaultEnabled);
  const foundSettings = searching ? settings.filter((s) => `${s.label} ${s.words}`.toLowerCase().includes(query.trim().toLowerCase())) : settings;
  const foundShims = searching && shims ? searchShims(shims, query).slice(0, 8) : [];
  const open = (r: Route): void => { setQuery(''); go(r); };
  const openShim = route.section === 'shim' ? shims?.find((s) => s.id === route.id) : undefined;

  return (
    <div className="flex h-screen bg-surface font-ui text-text">
      <aside className="flex w-62 flex-none flex-col overflow-y-auto border-r border-border-soft bg-surface-sunken px-3 py-4.5">
        <div className="flex items-center gap-2 px-2.5 pb-3.5 pt-0.5">
          <Logo />
          <span className="text-lg font-semibold tracking-heading">Shim for Chrome</span>
        </div>
        <div className="relative mx-0.5 mb-3">
          <span className="pointer-events-none absolute left-2.5 top-1/2 grid -translate-y-1/2 text-text-faint"><Icon name="search" size={14} /></span>
          <input
            id="settings-find"
            type="text"
            className="h-8 w-full rounded-md border border-border bg-surface-raised pl-8 pr-7 font-ui text-md text-text outline-none placeholder:text-text-faint focus:border-accent focus:shadow-glow"
            placeholder="Find a shim or setting"
            aria-label="Find a shim or setting"
            spellCheck={false}
            autoComplete="off"
            value={query}
            onChange={(e) => { setQuery(e.target.value); }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query) { e.preventDefault(); setQuery(''); }
              if (e.key === 'Enter') {
                const first = foundShims[0];
                const setting = foundSettings[0];
                if (first) open({ section: 'shim', id: first.id });
                else if (setting) open({ section: setting.id } as Route);
              }
            }}
          />
          {searching && (
            <button type="button" aria-label="Clear search" className="absolute right-2 top-1/2 grid -translate-y-1/2 cursor-pointer border-0 bg-transparent p-0.5 text-text-faint hover:text-text focus-ring" onClick={() => { setQuery(''); }}>
              <Icon name="close" size={12} />
            </button>
          )}
        </div>
        <nav aria-label="Settings sections" className="flex flex-col gap-px">
          <div className="section-label px-2.5 pb-1.5 pt-0.5 text-text-faint">Shims</div>
          {searching ? (
            foundShims.length ? foundShims.map((s) => (
              <button key={s.id} type="button" className={NAV_ITEM} onClick={() => { open({ section: 'shim', id: s.id }); }}>
                <SiteIcon host={s.hosts[0] ?? ''} />
                <span className="min-w-0 flex-1 truncate">{s.name}</span>
              </button>
            )) : <div className="px-2.5 py-1.5 text-md text-text-faint">No shims match</div>
          ) : (
            <>
              <button type="button" data-section="shims" aria-current={route.section === 'shims' ? 'page' : undefined} className={cn(NAV_ITEM, route.section === 'shims' && NAV_CURRENT, (route.section === 'shim' || route.section === 'add') && 'text-text')} onClick={() => { open({ section: 'shims' }); }}>
                <span className="grid"><Icon name="shims" size={16} /></span>
                <span className="min-w-0 flex-1 truncate">All shims</span>
                {shims && <span className="min-w-4.5 rounded-full bg-surface-raised px-1.25 text-center text-xs text-text-soft ring-1 ring-border-soft">{shims.length}</span>}
              </button>
              {route.section === 'shim' && openShim && (
                <div aria-current="page" className="my-0.5 ml-5.5 flex h-7.5 items-center gap-2 rounded-md bg-surface-raised px-2.5 text-md font-semibold ring-1 ring-border-soft">
                  <SiteIcon host={openShim.hosts[0] ?? ''} />
                  <span className="min-w-0 flex-1 truncate">{openShim.name}</span>
                </div>
              )}
              {route.section === 'add' && (
                <div aria-current="page" className="my-0.5 ml-5.5 flex h-7.5 items-center gap-2 rounded-md bg-surface-raised px-2.5 text-md font-semibold ring-1 ring-border-soft">
                  <span className="grid text-text-soft"><Icon name="plus" size={14} /></span>
                  <span className="min-w-0 flex-1 truncate">Add a shim</span>
                </div>
              )}
            </>
          )}
          {foundSettings.length > 0 && <div className="section-label px-2.5 pb-1.5 pt-3.5 text-text-faint">Settings</div>}
          {foundSettings.map((s) => {
            const on = !searching && route.section === s.id;
            return (
              <button key={s.id} type="button" data-section={s.id} aria-current={on ? 'page' : undefined} className={cn(NAV_ITEM, on && NAV_CURRENT)} onClick={() => { open({ section: s.id } as Route); }}>
                <span className="grid"><Icon name={s.icon} size={16} /></span>
                <span className="min-w-0 flex-1 truncate">{s.label}</span>
              </button>
            );
          })}
        </nav>
      </aside>
      <main className="min-w-0 flex-1 overflow-y-auto" style={{ scrollbarWidth: 'thin', scrollbarColor: 'var(--border) transparent' }}>
        <div className="mx-auto w-full max-w-170 px-6 pb-10 pt-8.5">{children}</div>
      </main>
    </div>
  );
}

/** A section's heading: its icon and title, and controls at its right. */
export function SectionHeading({ icon, lead, title, actions, id }: { icon?: IconName; lead?: ReactNode; title: ReactNode; actions?: ReactNode; id?: string }) {
  return (
    <header className="mb-5.5 flex items-center gap-2.5">
      {lead ?? (icon && <span className="grid text-text"><Icon name={icon} size={20} /></span>)}
      <h1 id={id} className="m-0 min-w-0 flex-1 truncate text-display font-semibold tracking-heading">{title}</h1>
      {actions}
    </header>
  );
}
