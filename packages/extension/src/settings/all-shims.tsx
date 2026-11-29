// All shims: every installed shim by the sites it runs on, with its switch,
// its status and the way to its page; a search over names and sites; and
// Add a .shim file, which a file dropped anywhere on the page also does.

import { useState } from 'react';
import type { ShimSummary } from '../messages';
import { Button } from '../ui/components/button';
import { Switch } from '../ui/components/switch';
import { Icon } from '../ui/icons';
import { cn } from '../ui/lib/cn';
import { groupBySite, searchShims, shimStatus } from '../ui/model';
import { ErrorLine, SiteIcon } from '../ui/parts';
import { act, useAction } from '../ui/worker';
import type { Route } from './route';
import { SectionHeading } from './shell';

export function AllShims({ shims, go, reload, dropping, onPickFile }: {
  shims: ShimSummary[];
  go: (route: Route) => void;
  reload: () => void;
  /** A file is being dragged over the page. */
  dropping: boolean;
  onPickFile: () => void;
}) {
  const [query, setQuery] = useState('');
  const found = searchShims(shims, query);
  const groups = groupBySite(found);
  const searching = query.trim() !== '';

  return (
    <>
      <SectionHeading
        icon="shims"
        title="All shims"
        actions={dropping ? (
          <span className="inline-flex h-7.5 items-center gap-1.5 rounded-md border-2 border-dashed border-highlight-deep bg-highlight px-3 text-sm font-semibold text-highlight-deep">
            <Icon name="upload" size={14} />Drop to add the .shim file
          </span>
        ) : (
          <Button id="add-shim" variant="primary" size="sm" onClick={onPickFile}><Icon name="plus" size={14} />Add a .shim file</Button>
        )}
      />
      {shims.length > 0 && (
        <div className="relative mb-5">
          <span className="pointer-events-none absolute left-2.5 top-1/2 grid -translate-y-1/2 text-text-faint"><Icon name="search" size={14} /></span>
          <input
            id="shims-search"
            type="search"
            className="h-8.5 w-full rounded-md border border-border bg-surface-raised pl-8 pr-20 font-ui text-md text-text outline-none placeholder:text-text-faint focus:border-accent focus:shadow-glow"
            placeholder="Search shims or sites"
            aria-label="Search shims or sites"
            spellCheck={false}
            value={query}
            onChange={(e) => { setQuery(e.target.value); }}
            onKeyDown={(e) => { if (e.key === 'Escape') setQuery(''); }}
          />
          {searching && <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-sm text-text-faint">{found.length} of {shims.length}</span>}
        </div>
      )}
      {shims.length === 0 && (
        <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border bg-surface-raised px-10 py-14 text-center">
          <span className="grid size-12 place-items-center rounded-full bg-surface-sunken text-text-soft"><Icon name="shims" size={22} /></span>
          <div className="mt-1 text-lg font-semibold">No shims yet</div>
          <div className="max-w-95 text-md text-text-soft">Shims are made in the Shim browser or with Claude Code and saved as .shim files. Add one, or drop it on this page.</div>
        </div>
      )}
      {shims.length > 0 && found.length === 0 && <div className="px-1 text-md text-text-faint">No shims match “{query.trim()}”.</div>}
      {groups.map((group) => (
        <section key={group.key} className="mb-4.5" aria-label={group.label}>
          <div className="mx-1 mb-2 flex items-center gap-2">
            <SiteIcon host={group.iconHost} />
            <h2 className="m-0 text-md font-semibold">{group.label}</h2>
          </div>
          <div className="overflow-hidden rounded-md border border-border bg-surface-raised">
            {group.shims.map((shim) => <ShimRow key={shim.id} shim={shim} go={go} reload={reload} />)}
          </div>
        </section>
      ))}
    </>
  );
}

function ShimRow({ shim, go, reload }: { shim: ShimSummary; go: (route: Route) => void; reload: () => void }) {
  const status = shimStatus(shim);
  const toggle = useAction();
  const open = (): void => { go({ section: 'shim', id: shim.id }); };
  return (
    <div className="border-t border-border-soft first:border-t-0" data-shim={shim.id} data-name={shim.name} data-status={status.bucket}>
      <div className="flex items-center gap-3 py-2.5 pl-3.5 pr-2">
        <Switch
          checked={shim.enabled && !shim.needsFullMode}
          disabled={shim.needsFullMode || toggle.busy}
          aria-label={`${shim.name} on`}
          onCheckedChange={(on) => { void toggle.run(() => act({ type: 'shims.setEnabled', id: shim.id, enabled: on })).then(reload); }}
        />
        <button type="button" className="min-w-0 flex-1 cursor-pointer border-0 bg-transparent p-0 text-left font-ui focus-ring" onClick={open}>
          <span className="block truncate text-md font-medium text-text">{shim.name}</span>
          {status.text && status.tone !== 'off' && <span className={cn('block text-sm', status.tone === 'blocked' ? 'text-danger' : 'text-highlight-deep')}>{status.text}</span>}
        </button>
        {status.bucket === 'setup' && (
          <button type="button" className="inline-flex h-6.5 flex-none cursor-pointer items-center rounded-md border-0 bg-highlight px-2.5 font-ui text-sm font-medium text-highlight-deep hover:bg-highlight-soft focus-ring" onClick={open}>Set up</button>
        )}
        <button type="button" aria-label={`Open ${shim.name}`} className="grid size-7 flex-none cursor-pointer place-items-center rounded-md border-0 bg-transparent text-text-soft hover:bg-hover hover:text-text focus-ring" onClick={open}>
          <Icon name="chevron-right" size={14} />
        </button>
      </div>
      <ErrorLine error={toggle.error} className="px-3.5 pb-2" />
    </div>
  );
}
