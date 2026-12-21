// The toolbar popup, built around the tab it opens on: the site, how many
// shims run there and how, and just those shims, one quiet row each (switch,
// name, one status line, ⋯). What needs the person comes first (an agent at
// work on the tab, a vault to unlock, user scripts to allow, a reload to
// apply); everything else is one click away in the settings page (⚙). Remove
// is immediate, with Undo. Everything shown is data from the worker or the
// tab, rendered as text.

import { StrictMode, useCallback, useEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { ShimSummary, RemovingShim, SessionView, VaultView, BridgeStatus } from '../messages';
import type { ExtensionMode } from '../capabilities';
import { Button } from '../ui/components/button';
import { Switch } from '../ui/components/switch';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/components/dropdown-menu';
import { Spinner } from '../ui/components/spinner';
import { Icon, type IconName } from '../ui/icons';
import { cn } from '../ui/lib/cn';
import { LINKS, bridgeStateText, fixPrompt, moveTo, historyRows, shimStatus, shimsOn, siteHeadline, tabSite, type TabSite } from '../ui/model';
import { ErrorLine, Logo, SiteIcon } from '../ui/parts';
import { UnlockForm, UnlockScope } from '../ui/vault-forms';
import { act, download, errorText, useAction, worker } from '../ui/worker';
import { settingsPath, type Route } from '../settings/route';

interface PopupData {
  mode: ExtensionMode;
  shims: ShimSummary[];
  /** Removals Undo can still reach. */
  removing: RemovingShim[];
  vault: VaultView | null;
  bridge: BridgeStatus | null;
  sessions: SessionView[];
  tab: { id: number | null; site: TabSite };
}

type Loaded = { state: 'loading' } | { state: 'ready'; data: PopupData } | { state: 'failed'; error: string };

/** Opens a settings section in a tab and closes the popup. */
function openSettings(route: Route): void {
  void chrome.tabs.create({ url: chrome.runtime.getURL(settingsPath(route)) });
  window.close();
}

function openUrl(url: string): void {
  void chrome.tabs.create({ url });
  window.close();
}

async function loadAll(): Promise<PopupData> {
  const [list, vault, bridge, sessions, tabs] = await Promise.all([
    worker.shims(),
    worker.vault().catch(() => null),
    worker.bridge().catch(() => null),
    worker.sessions().catch(() => []),
    chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []),
  ]);
  const tab = tabs[0];
  return { ...list, vault, bridge, sessions, tab: { id: tab?.id ?? null, site: tabSite(tab?.url) } };
}

function Popup() {
  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' });
  const reload = useCallback(() => {
    loadAll().then(
      (data) => { setLoaded({ state: 'ready', data }); },
      (err: unknown) => { setLoaded({ state: 'failed', error: errorText(err) }); },
    );
  }, []);
  useEffect(() => { reload(); }, [reload]);
  // A vault shim switched on here only starts with the next page load.
  const [reloadHint, setReloadHint] = useState(false);
  // Undo lasts as long as the worker keeps the removal open: look again when the first one ends.
  const firstEnd = loaded.state === 'ready' && loaded.data.removing.length ? Math.min(...loaded.data.removing.map((r) => r.until)) : null;
  useEffect(() => {
    if (firstEnd === null) return;
    const t = setTimeout(reload, Math.max(0, firstEnd - Date.now()) + 250);
    return () => { clearTimeout(t); };
  }, [firstEnd, reload]);
  const [history, setHistory] = useState<ShimSummary | null>(null);
  const [reordering, setReordering] = useState(false);

  if (loaded.state === 'loading') return <Frame><div className="flex justify-center p-6 text-text-faint"><Spinner size={16} /></div></Frame>;
  if (loaded.state === 'failed') return <Frame><NotResponding /></Frame>;
  const data = loaded.data;
  if (history) return <Frame><History shim={history} onBack={() => { setHistory(null); reload(); }} /></Frame>;

  const { site } = data.tab;
  const here = site.kind === 'web' ? shimsOn(data.shims, site.hostname, site.port) : [];
  const removedHere = site.kind === 'web' ? shimsOn(data.removing, site.hostname, site.port) : [];
  const session = data.sessions.find((s) => s.tabId !== null && s.tabId === data.tab.id);

  return (
    <Frame>
      <Header data={data} reload={reload} />
      {session && <AgentBanner session={session} onStopped={reload} />}
      {data.shims.length === 0 && data.removing.length === 0 ? <FirstRun /> : site.kind === 'internal' ? (
        <InternalPage label={site.label} />
      ) : site.kind === 'web' ? (
        <>
          <div className="flex items-center gap-2.5 px-3.5 pb-2.5">
            <SiteIcon host={site.hostname} />
            <div className="min-w-0 flex-1">
              <div id="site-host" className="truncate text-md font-semibold">{site.hostname}</div>
              {here.length > 0 && <div id="site-headline" className="text-sm text-text-soft">{reordering ? 'Reorder · the top one wins' : siteHeadline(here)}</div>}
            </div>
          </div>
          {here.length === 0 && removedHere.length === 0 ? <NoShimsHere host={site.hostname} /> : (
            <>
              {reordering && here.length > 1 && (
                <ReorderList shims={here} onDone={(saved) => { setReordering(false); if (saved) reload(); }} />
              )}
              {!reordering && here.length > 0 && (
                <div className="mx-2.5 overflow-hidden rounded-lg border border-border bg-surface-raised shadow-soft">
                  {here.map((shim) => (
                    <ShimRow
                      key={shim.id}
                      shim={shim}
                      editing={session?.shimId === shim.id}
                      onChanged={(turnedOn) => { if (turnedOn && shim.vault) setReloadHint(true); reload(); }}
                      onRemoved={reload}
                      onHistory={() => { setHistory(shim); }}
                      onReorder={here.length > 1 ? () => { setReordering(true); } : undefined}
                    />
                  ))}
                </div>
              )}
              {removedHere.map((r) => <Removed key={r.id} shim={r} onUndone={() => { if (r.vault) setReloadHint(true); reload(); }} />)}
              {!reordering && <Needs data={data} here={here} reloadHint={reloadHint} tabId={data.tab.id} host={site.hostname} reload={reload} />}
            </>
          )}
        </>
      ) : (
        <div className="px-3.5 pb-2 text-md text-text-soft">Open a website to see the shims that run there.</div>
      )}
      <div className="h-2.5" />
    </Frame>
  );
}

function Frame({ children }: { children: ReactNode }) {
  // popup-frame: grows while a menu is open (ui/styles/tailwind.css), since
  // Chrome sizes the popup to the page and a menu doesn't count toward it.
  return <div className="popup-frame w-90 bg-surface pb-0.5 text-md text-text">{children}</div>;
}

const ICON_BUTTON = 'grid size-7 flex-none cursor-pointer place-items-center rounded-md border-0 bg-transparent p-0 text-text-soft hover:bg-hover hover:text-text focus-ring is-open:bg-hover';

function Header({ data, reload }: { data: PopupData; reload: () => void }) {
  const bridge = useAction();
  return (
    <header className="flex items-center gap-2 pb-2.5 pl-3.5 pr-2.5 pt-3">
      <Logo className="size-5.5" />
      <span className="flex-1 text-lg font-semibold tracking-heading">Shim</span>
      <DropdownMenu>
        <DropdownMenuTrigger aria-label="Add a shim" title="Add a shim" className={ICON_BUTTON}><Icon name="plus" size={16} /></DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-75">
          <MenuEntry icon="file" label="Add a .shim file…" detail="Exported from Shim or saved by Claude Code" onSelect={() => { openSettings({ section: 'add' }); }} />
          <MenuEntry icon="agent" label="Make one with Claude Code" detail="Describe the change and it saves a .shim file" onSelect={() => { openUrl(LINKS.help); }} />
          <MenuEntry icon="globe" label="Make one in the Shim browser" detail="Point at the page and say what to change" onSelect={() => { openUrl(LINKS.browser); }} />
        </DropdownMenuContent>
      </DropdownMenu>
      <DropdownMenu>
        <DropdownMenuTrigger id="popup-settings" aria-label="Shim for Chrome settings" title="Shim for Chrome settings" className={ICON_BUTTON}><Icon name="settings" size={16} /></DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-65">
          {data.bridge && (
            <DropdownMenuItem
              className={bridgeStateText(data.bridge) ? 'h-auto py-2' : undefined}
              // The whole row is the switch: a menu moves focus between its items, so the row toggles.
              onSelect={(e) => {
                e.preventDefault();
                const on = !(data.bridge?.enabled ?? false);
                void bridge.run(() => act({ type: 'bridge.setEnabled', enabled: on })).then(reload);
              }}
            >
              <span className="grid flex-none text-text-soft"><Icon name="agent" size={14} /></span>
              <span className="min-w-0 flex-1">
                <span className="block">Coding agents</span>
                {bridgeStateText(data.bridge) && <span className="block text-xs text-text-faint">{bridgeStateText(data.bridge)}</span>}
              </span>
              <Switch
                id="popup-bridge"
                checked={data.bridge.enabled}
                disabled={bridge.busy}
                tabIndex={-1}
                aria-label="Let coding agents work on your tabs"
                className="pointer-events-none"
              />
            </DropdownMenuItem>
          )}
          {bridge.error && <ErrorLine error={bridge.error} className="px-2.5 pb-1" />}
          {data.vault?.enabled && <MenuEntry icon="lock" label="Secrets vault" value={vaultWord(data.vault)} onSelect={() => { openSettings({ section: 'vault' }); }} />}
          <MenuEntry icon="user-scripts" label="User scripts" value={data.mode === 'full' ? 'On' : 'Off'} onSelect={() => { openSettings({ section: 'scripts' }); }} />
          <DropdownMenuSeparator />
          <MenuEntry icon="shims" label="All shims" value={String(data.shims.length)} onSelect={() => { openSettings({ section: 'shims' }); }} />
          <MenuEntry icon="settings" label="All settings" onSelect={() => { openSettings({ section: 'shims' }); }} />
          <MenuEntry icon="external" label="Help and setup guide" onSelect={() => { openUrl(LINKS.help); }} />
          <MenuEntry icon="info" label="About Shim for Chrome" onSelect={() => { openSettings({ section: 'about' }); }} />
        </DropdownMenuContent>
      </DropdownMenu>
    </header>
  );
}

function vaultWord(v: VaultView): string {
  return v.state === 'unlocked' ? 'Unlocked' : v.state === 'locked' ? 'Locked' : v.state === 'none' ? 'Not set up' : 'Can’t be read';
}

function MenuEntry({ icon, label, detail, value, onSelect }: { icon: IconName; label: string; detail?: string; value?: string; onSelect: () => void }) {
  return (
    <DropdownMenuItem onSelect={onSelect} className={detail ? 'h-auto items-start py-2' : undefined}>
      <span className={cn('grid flex-none text-text-soft', detail && 'mt-0.5')}><Icon name={icon} size={14} /></span>
      <span className="min-w-0 flex-1">
        <span className="block">{label}</span>
        {detail && <span className="block text-xs text-text-faint">{detail}</span>}
      </span>
      {value !== undefined && <span className="inline-flex flex-none items-center gap-0.5 text-sm text-text-faint">{value}<Icon name="chevron-right" size={12} /></span>}
    </DropdownMenuItem>
  );
}

function ShimRow({ shim, editing, onChanged, onRemoved, onHistory, onReorder }: { shim: ShimSummary; editing: boolean; onChanged: (turnedOn: boolean) => void; onRemoved: () => void; onHistory: () => void; onReorder?: (() => void) | undefined }) {
  const status = shimStatus(shim);
  const action = useAction();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const line = editing ? 'Being edited · preview' : status.tone === 'off' ? null : status.text;
  const tone = editing ? 'text-accent' : status.tone === 'blocked' ? 'text-danger' : 'text-highlight-deep';
  const lineIcon: IconName = editing ? 'agent' : status.bucket === 'setup' ? 'key' : status.bucket === 'vault' ? 'lock' : status.bucket === 'blocked' ? 'user-scripts' : 'warning';
  return (
    <div className="border-t border-border-soft py-2.5 pl-3 pr-1.5 first:border-t-0" data-shim={shim.id} data-name={shim.name} data-status={editing ? 'editing' : status.bucket}>
      <div className="flex items-center gap-2.5">
        <Switch
          checked={shim.enabled && !shim.needsFullMode}
          disabled={shim.needsFullMode || action.busy}
          aria-label={`${shim.name} on`}
          onCheckedChange={(on) => { void action.run(() => act({ type: 'shims.setEnabled', id: shim.id, enabled: on })).then((ok) => { if (ok) onChanged(on); }); }}
        />
        <div className="min-w-0 flex-1">
          <div className="truncate text-md font-medium">{shim.name}</div>
          {line && (
            <div className={cn('mt-px flex items-center gap-1.25 text-sm', tone)}>
              <span className="grid flex-none"><Icon name={lineIcon} size={12} /></span>
              <span className="truncate">{line}</span>
            </div>
          )}
        </div>
        {!editing && status.bucket === 'setup' && <Chip onClick={() => { openSettings({ section: 'shim', id: shim.id }); }}>Set up</Chip>}
        {!editing && status.bucket === 'review' && <Chip onClick={() => { setOpen(!open); }}>{open ? 'Hide' : 'Why?'}</Chip>}
        <DropdownMenu>
          <DropdownMenuTrigger aria-label={`More for ${shim.name}`} title={`More for ${shim.name}`} className={ICON_BUTTON}><Icon name="more" size={16} /></DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => { openSettings({ section: 'shim', id: shim.id }); }}><Icon name="settings" size={14} />Settings</DropdownMenuItem>
            <DropdownMenuItem onSelect={onHistory}><Icon name="history" size={14} />History</DropdownMenuItem>
            {onReorder && <DropdownMenuItem onSelect={onReorder}><Icon name="reorder" size={14} />Reorder</DropdownMenuItem>}
            <DropdownMenuItem onSelect={() => { void action.run(async () => { const f = await worker.exportFile(shim.id); download(f.fileName, f.file); }); }}><Icon name="download" size={14} />Export .shim file</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => { void action.run(async () => { const f = await worker.exportFile(shim.id, true); download(f.fileName, f.file); }); }}><Icon name="download" size={14} />Export with data and history</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem danger onSelect={() => { void action.run(() => act({ type: 'shims.remove', id: shim.id })).then((ok) => { if (ok) onRemoved(); }); }}><Icon name="trash" size={14} />Remove</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {open && shim.review.length > 0 && (
        <div className="ml-10.5 mr-1.5 mt-2 rounded-md bg-highlight-soft px-3 py-2.5 text-sm">
          {shim.review.map((r) => <div key={r.ruleId}><span className="font-medium">“{r.ruleId}”</span> {r.reason}</div>)}
          <div className="mt-1 text-text-soft">It’s held instead of guessing. The other rules still run.</div>
          <div className="mt-2 flex gap-1.5">
            <Button size="sm" variant="secondary" onClick={() => { void navigator.clipboard.writeText(fixPrompt(shim)).then(() => { setCopied(true); }); }}>
              <Icon name={copied ? 'check' : 'copy'} size={14} />{copied ? 'Copied' : 'Copy fix prompt'}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => { openUrl(LINKS.browser); }}>Shim browser</Button>
          </div>
        </div>
      )}
      <ErrorLine error={action.error} className="ml-10.5 mt-1" />
    </div>
  );
}

/**
 * This site's shims in cascade order, to drag (or move with the arrows) into
 * a new one; Done saves it among the places they already hold.
 */
function ReorderList({ shims, onDone }: { shims: ShimSummary[]; onDone: (saved: boolean) => void }) {
  const start = shims.map((s) => s.id);
  const [order, setOrder] = useState(start);
  const [dragging, setDragging] = useState<string | null>(null);
  const action = useAction();
  const byId = new Map(shims.map((s) => [s.id, s]));
  const changed = order.join('\n') !== start.join('\n');
  const done = (): void => {
    if (!changed) { onDone(false); return; }
    void action.run(() => act({ type: 'shims.reorder', ids: order })).then((ok) => { if (ok) onDone(true); });
  };
  return (
    <>
      <div id="popup-reorder" className="mx-2.5 overflow-hidden rounded-lg border border-border bg-surface-raised shadow-soft">
        {order.map((id, i) => {
          const shim = byId.get(id);
          if (!shim) return null;
          return (
            <div
              key={id}
              data-reorder={id}
              draggable
              onDragStart={(e) => { setDragging(id); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', id); }}
              onDragOver={(e) => {
                if (!dragging || dragging === id) return;
                e.preventDefault();
                const box = e.currentTarget.getBoundingClientRect();
                const below = e.clientY > box.top + box.height / 2;
                const from = order.indexOf(dragging);
                const to = i + (below ? 1 : 0);
                setOrder(moveTo(order, dragging, to > from ? to - 1 : to));
              }}
              onDrop={(e) => { e.preventDefault(); }}
              onDragEnd={() => { setDragging(null); }}
              className={cn('flex cursor-grab items-center gap-2 border-t border-border-soft bg-surface-raised py-2 pl-2.5 pr-1.5 first:border-t-0', dragging === id && 'opacity-50')}
            >
              <span className="grid flex-none text-text-faint"><Icon name="grip" size={14} /></span>
              <span className="min-w-0 flex-1 truncate text-md font-medium">{shim.name}</span>
              <button type="button" aria-label={`Move ${shim.name} up`} disabled={i === 0} className={cn(ICON_BUTTON, 'disabled:opacity-30')} onClick={() => { setOrder(moveTo(order, id, i - 1)); }}><Icon name="chevron-up" size={14} /></button>
              <button type="button" aria-label={`Move ${shim.name} down`} disabled={i === order.length - 1} className={cn(ICON_BUTTON, 'disabled:opacity-30')} onClick={() => { setOrder(moveTo(order, id, i + 1)); }}><Icon name="chevron-down" size={14} /></button>
            </div>
          );
        })}
      </div>
      <ErrorLine error={action.error} className="mx-3.5 mt-2" />
      <div className="mx-2.5 mt-2.5 flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={() => { onDone(false); }}>Cancel</Button>
        <Button id="popup-reorder-done" size="sm" variant="primary" disabled={action.busy} onClick={done}>Done</Button>
      </div>
    </>
  );
}

function Chip({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className="inline-flex h-6.5 flex-none cursor-pointer items-center whitespace-nowrap rounded-md border-0 bg-highlight px-2.5 font-ui text-sm font-medium text-highlight-deep hover:bg-highlight-soft focus-ring" onClick={onClick}>
      {children}
    </button>
  );
}

/** What waits on the person on this site, below the shims: user scripts, the vault, a reload. */
function Needs({ data, here, reloadHint, tabId, host, reload }: { data: PopupData; here: ShimSummary[]; reloadHint: boolean; tabId: number | null; host: string; reload: () => void }) {
  const [dismissed, setDismissed] = useState(false);
  const blocked = here.filter((s) => s.needsFullMode);
  const waiting = here.filter((s) => s.waitingForVault);
  return (
    <>
      {blocked.length > 0 && !dismissed && (
        <Panel icon="user-scripts" title={`Allow user scripts to run ${blocked.length === 1 ? 'this shim' : 'these shims'}`}>
          <div className="text-sm text-text-soft">Chrome keeps shims that run code off until you allow user scripts for Shim for Chrome.</div>
          <div className="mt-2.5 flex gap-1.5">
            <Button size="sm" variant="primary" onClick={() => { openSettings({ section: 'scripts' }); }}>Show me how</Button>
            <Button size="sm" variant="ghost" onClick={() => { setDismissed(true); }}>Not now</Button>
          </div>
        </Panel>
      )}
      {waiting.length > 0 && data.vault?.state === 'locked' && (
        <Panel icon="lock" title="Unlock the secrets vault">
          {/* Unlocking is for the whole vault: every key it lets go out is named, not only this site's. */}
          {data.vault.grants.length
            ? <UnlockScope id="popup-unlock-grants" grants={data.vault.grants} />
            : <ul id="popup-unlock-grants" className="m-0 list-none p-0 text-sm">{waiting.map((s) => <li key={s.id} className="truncate text-text">{s.name}</li>)}</ul>}
          <div className="h-2.5" />
          <UnlockForm idPrefix="popup" onDone={() => { reload(); }} autoFocus />
        </Panel>
      )}
      {reloadHint && (
        <Panel icon="reload" title="Reload to apply">
          <div className="text-sm text-text-soft">Shims that run code or keep secrets start with the next page load.</div>
          {tabId !== null && <div className="mt-2.5"><Button size="sm" variant="primary" onClick={() => { void chrome.tabs.reload(tabId); window.close(); }}><Icon name="reload" size={14} />Reload {host}</Button></div>}
        </Panel>
      )}
    </>
  );
}

function Panel({ icon, title, children }: { icon: IconName; title: string; children: ReactNode }) {
  return (
    <div role="status" className="mx-2.5 mt-2.5 rounded-lg bg-highlight-soft px-3 py-2.5">
      <div className="flex items-center gap-2 text-md font-semibold text-highlight-deep"><Icon name={icon} size={14} />{title}</div>
      <div className="mt-1">{children}</div>
    </div>
  );
}

function Removed({ shim, onUndone }: { shim: RemovingShim; onUndone: () => void }) {
  const action = useAction();
  return (
    <div role="status" className="mx-2.5 mt-2.5 flex items-center gap-2 rounded-lg border border-border-soft bg-surface-raised px-3 py-2 text-sm">
      <span className="min-w-0 flex-1 truncate">Removed “{shim.name}”</span>
      <Button id={`popup-undo-${shim.id}`} data-undo variant="link" size="sm" disabled={action.busy} onClick={() => { void action.run(() => act({ type: 'shims.undoRemove', id: shim.id })).then((ok) => { if (ok) onUndone(); }); }}>Undo</Button>
      <ErrorLine error={action.error} />
    </div>
  );
}

function AgentBanner({ session, onStopped }: { session: SessionView; onStopped: () => void }) {
  const action = useAction();
  return (
    <div id="popup-agent" role="status" className="mx-2.5 mb-2.5 flex items-center gap-2.5 rounded-lg bg-accent-soft px-3 py-2.5">
      <span className="grid size-7 flex-none place-items-center rounded-md bg-surface-raised text-accent"><Icon name="agent" size={16} /></span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-md font-semibold">{session.agent} is working on this tab</div>
        <div className="truncate text-sm text-text-soft">{session.created ? 'Making' : 'Editing'} “{session.shimName}”</div>
        <ErrorLine error={action.error} />
      </div>
      <Button size="sm" variant="secondary" disabled={action.busy} onClick={() => { void action.run(() => act({ type: 'sessions.stop', sessionId: session.sessionId })).then((ok) => { if (ok) onStopped(); }); }}>Stop</Button>
    </div>
  );
}

function Empty({ icon, title, children, actions, id }: { icon?: ReactNode; title: string; children?: ReactNode; actions?: ReactNode; id?: string }) {
  return (
    <div id={id} className="mx-2.5 flex flex-col items-center rounded-lg border border-border-soft bg-surface-raised px-5 py-5 text-center">
      {icon}
      <div className="mt-1.5 text-md font-semibold">{title}</div>
      {children && <div className="mt-1 text-sm text-text-soft">{children}</div>}
      {actions && <div className="mt-3.5 flex gap-1.5">{actions}</div>}
    </div>
  );
}

function FirstRun() {
  return (
    <Empty
      id="popup-first"
      icon={<span className="grid size-10 place-items-center rounded-full bg-surface-sunken text-text-soft"><Icon name="shims" size={20} /></span>}
      title="Shims change websites the way you want"
      actions={(
        <>
          <Button size="sm" variant="primary" onClick={() => { openSettings({ section: 'add' }); }}>Add a .shim file</Button>
          <Button size="sm" variant="secondary" onClick={() => { openUrl(LINKS.browser); }}>Get the Shim browser</Button>
        </>
      )}
    >
      Hide what you don’t need, add what’s missing. Shims are made in the Shim browser or with Claude Code and saved as .shim files. Shim for Chrome runs them here.
    </Empty>
  );
}

function NoShimsHere({ host }: { host: string }) {
  return (
    <Empty
      id="popup-none"
      title={`Nothing changes ${host} yet`}
      actions={(
        <>
          <Button size="sm" variant="primary" onClick={() => { openSettings({ section: 'add' }); }}>Add a .shim file</Button>
          <Button size="sm" variant="secondary" onClick={() => { openUrl(LINKS.howTo); }}>How to make one</Button>
        </>
      )}
    >
      Make a shim in the Shim browser or with Claude Code, then add its .shim file here.
    </Empty>
  );
}

function InternalPage({ label }: { label: string }) {
  return (
    <div id="popup-internal" className="flex items-center gap-2.5 px-3.5 pb-2.5">
      <span className="grid size-4 flex-none place-items-center text-text-faint"><Icon name="shield" size={14} /></span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-md font-semibold">{label}</div>
        <div className="text-sm text-text-soft">Chrome doesn’t let extensions change this page</div>
      </div>
    </div>
  );
}

function NotResponding() {
  return (
    <div id="popup-error" className="px-3.5 py-3.5">
      <div className="flex items-center gap-2"><Logo className="size-5.5" /><span className="text-md font-semibold">Shim for Chrome isn’t responding</span></div>
      <div className="mt-1 text-sm text-text-soft">Your shims may not run until it restarts.</div>
      <Button className="mt-3" size="sm" variant="primary" onClick={() => { chrome.runtime.reload(); }}><Icon name="reload" size={14} />Restart Shim for Chrome</Button>
    </div>
  );
}

function History({ shim, onBack }: { shim: ShimSummary; onBack: () => void }) {
  const [rows, setRows] = useState<ReturnType<typeof historyRows> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const action = useAction();
  const load = useCallback(() => {
    worker.versions(shim.id).then((v) => { setRows(historyRows(v, shim.version)); }, (err: unknown) => { setError(errorText(err)); });
  }, [shim.id, shim.version]);
  useEffect(() => { load(); }, [load]);
  return (
    <div id="popup-history">
      <header className="flex items-center gap-2 pb-2 pl-2 pr-3.5 pt-3">
        <button type="button" aria-label="Back" className={ICON_BUTTON} onClick={onBack}><Icon name="chevron-left" size={16} /></button>
        <div className="min-w-0 flex-1">
          <div className="text-lg font-semibold tracking-heading">History</div>
          <div className="truncate text-sm text-text-soft">{shim.name}</div>
        </div>
      </header>
      <ErrorLine error={error ?? action.error} className="px-3.5 pb-2" />
      {rows && (
        <div className="mx-2.5 mb-2.5 overflow-hidden rounded-lg border border-border bg-surface-raised">
          {rows.map((v) => (
            <div key={v.version} className="flex items-center gap-2.5 border-t border-border-soft px-3 py-2.5 first:border-t-0">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-md font-medium">{v.title}{v.current && <span className="rounded-full bg-success-soft px-1.5 text-xs font-medium text-success-deep">Current</span>}</div>
                <div className="truncate text-sm text-text-soft">{v.detail}</div>
              </div>
              {!v.current && (
                <Button size="sm" variant="secondary" disabled={action.busy} onClick={() => { void action.run(() => act({ type: 'shims.restore', id: shim.id, version: v.version })).then((ok) => { if (ok) onBack(); }); }}>Restore</Button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<StrictMode><Popup /></StrictMode>);
