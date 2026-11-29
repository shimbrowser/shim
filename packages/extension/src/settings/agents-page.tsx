// Coding agents: the switch that lets an agent (Claude Code, Codex, anything
// with shim-mcp) connect through the Shim helper, whether it's connected, the
// sessions open now with Stop, and the sites allowed until Chrome restarts.

import { useCallback, useEffect, useState } from 'react';
import type { BridgeStatus, SessionView } from '../messages';
import { Button } from '../ui/components/button';
import { Switch } from '../ui/components/switch';
import { Icon } from '../ui/icons';
import { cn } from '../ui/lib/cn';
import { Callout, ErrorLine, SettingsBlock, SettingsCard, SettingsRow, SiteIcon } from '../ui/parts';
import { bridgeStateText } from '../ui/model';
import { act, useAction, useLoad, worker } from '../ui/worker';
import { SectionHeading } from './shell';

const POLL_MS = 2000;

export function agoText(at: number, now: number = Date.now()): string {
  const min = Math.floor((now - at) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  return `${h} hour${h === 1 ? '' : 's'} ago`;
}

export function AgentsPage() {
  const load = useCallback(async (): Promise<{ bridge: BridgeStatus; sessions: SessionView[] }> => {
    const [bridge, sessions] = await Promise.all([worker.bridge(), worker.sessions()]);
    return { bridge, sessions };
  }, []);
  const [loaded, reload] = useLoad(load);
  // A connection and its sessions come and go on their own: look again while the page is open.
  useEffect(() => {
    const t = setInterval(reload, POLL_MS);
    return () => { clearInterval(t); };
  }, [reload]);
  const toggle = useAction();
  const [copied, setCopied] = useState(false);

  if (loaded.state !== 'ready') {
    return (
      <>
        <SectionHeading icon="agent" title="Coding agents" />
        {loaded.state === 'failed' && <ErrorLine error={loaded.error} />}
      </>
    );
  }
  const { bridge, sessions } = loaded.value;
  const failed = bridge.enabled && !bridge.connected && bridge.error !== null;
  const command = `shim extension install-host --extension-id ${chrome.runtime.id}`;
  const state = bridgeStateText(bridge);

  return (
    <>
      <SectionHeading icon="agent" title="Coding agents" />
      {failed && (
        <Callout
          id="agents-error"
          icon="warning"
          title="Not connected"
          className="mb-6"
          actions={(
            <>
              <Button size="sm" variant="secondary" onClick={() => { void navigator.clipboard.writeText(command).then(() => { setCopied(true); }); }}>
                <Icon name={copied ? 'check' : 'copy'} size={14} />{copied ? 'Copied' : 'Copy'}
              </Button>
              <Button size="sm" variant="primary" disabled={toggle.busy} onClick={() => {
                void toggle.run(async () => {
                  await act({ type: 'bridge.setEnabled', enabled: false });
                  await act({ type: 'bridge.setEnabled', enabled: true });
                }).then(reload);
              }}>
                Try again
              </Button>
            </>
          )}
        >
          Chrome couldn’t find the Shim helper on this device. Run this once in a terminal, then try again.
          <code className="mt-2 block rounded-md bg-surface-raised px-2.5 py-1.5 font-mono text-sm text-text">{command}</code>
        </Callout>
      )}
      <SettingsBlock title="Connection" icon="agent">
        <SettingsCard>
          <SettingsRow
            icon="agent"
            label="Let coding agents work on your tabs"
            description="Claude Code, Codex or any agent with shim-mcp can preview changes on a live tab and save them as a new version."
            control={(
              <Switch
                id="bridge-enabled"
                checked={bridge.enabled}
                disabled={toggle.busy}
                aria-label="Let coding agents work on your tabs"
                onCheckedChange={(on) => { void toggle.run(() => act({ type: 'bridge.setEnabled', enabled: on })).then(reload); }}
              />
            )}
          >
            {state && (
              <div id="bridge-state" className="flex items-center gap-1.5 text-sm text-text-soft">
                <span aria-hidden="true" className={cn('size-2 rounded-full', bridge.connected ? 'bg-success' : failed ? 'bg-danger' : 'bg-border-strong')} />
                {state}
              </div>
            )}
            <ErrorLine error={toggle.error} />
          </SettingsRow>
        </SettingsCard>
      </SettingsBlock>
      {sessions.length > 0 && (
        <SettingsBlock title="Open sessions" icon="code">
          <SettingsCard>{sessions.map((s) => <SessionRow key={s.sessionId} session={s} onStopped={reload} />)}</SettingsCard>
        </SettingsBlock>
      )}
      {bridge.allowedSites.length > 0 && (
        <SettingsBlock title="Allowed sites" icon="globe">
          <SettingsCard>{bridge.allowedSites.map((site) => <AllowedRow key={site} site={site} onRemoved={reload} />)}</SettingsCard>
        </SettingsBlock>
      )}
    </>
  );
}

function SessionRow({ session, onStopped }: { session: SessionView; onStopped: () => void }) {
  const action = useAction();
  return (
    <SettingsRow
      lead={session.hostname ? <span className="grid size-8 flex-none place-items-center rounded-sm bg-surface-sunken"><SiteIcon host={session.hostname} /></span> : undefined}
      icon="agent"
      label={`${session.agent}${session.hostname ? ` · ${session.hostname}` : ''}`}
      description={`${session.created ? 'Making' : 'Editing'} “${session.shimName}”${session.startedAt ? ` · started ${agoText(session.startedAt)}` : ''}`}
      control={<Button size="sm" variant="secondary" disabled={action.busy} onClick={() => { void action.run(() => act({ type: 'sessions.stop', sessionId: session.sessionId })).then(onStopped); }}>Stop</Button>}
    >
      <ErrorLine error={action.error} />
    </SettingsRow>
  );
}

function AllowedRow({ site, onRemoved }: { site: string; onRemoved: () => void }) {
  const action = useAction();
  return (
    <SettingsRow
      lead={<span className="grid size-8 flex-none place-items-center rounded-sm bg-surface-sunken"><SiteIcon host={site} /></span>}
      label={site}
      description="Until Chrome restarts"
      control={<Button size="sm" variant="ghost" disabled={action.busy} onClick={() => { void action.run(() => act({ type: 'bridge.forget', scope: site })).then(onRemoved); }}>Remove</Button>}
    >
      <ErrorLine error={action.error} />
    </SettingsRow>
  );
}
