// User scripts: whether Chrome lets Shim for Chrome run shims that run code,
// which shims wait on it, and the three steps to turn it on. The switch is on
// Chrome's own page for the extension; this page can open it, never flip it.

import type { ExtensionMode } from '../capabilities';
import type { ShimSummary } from '../messages';
import { Button } from '../ui/components/button';
import { Icon } from '../ui/icons';
import { namesList } from '../ui/model';
import { SettingsBlock, SettingsCard, SettingsRow } from '../ui/parts';
import { SectionHeading } from './shell';

export function openExtensionPage(): void {
  void chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` });
}

export function ScriptsPage({ mode, shims }: { mode: ExtensionMode; shims: ShimSummary[] }) {
  const waiting = shims.filter((s) => s.needsFullMode).map((s) => s.name);
  if (mode === 'full') {
    return (
      <>
        <SectionHeading icon="user-scripts" title="User scripts" />
        <div id="scripts-on" className="mb-6 rounded-md border border-border bg-surface-raised px-3.5 py-3">
          <div className="flex items-center gap-2 text-md font-semibold"><span className="size-2 rounded-full bg-success" aria-hidden="true" />User scripts are on</div>
          <div className="mt-0.5 text-sm text-text-soft">Shims that run code can run. You can turn it off on Shim for Chrome’s page in Chrome.</div>
        </div>
        <SettingsCard>
          <SettingsRow icon="external" label="Shim for Chrome’s Chrome page" description="Where “Allow user scripts” is." control={<Button size="sm" variant="secondary" onClick={openExtensionPage}>Open</Button>} />
        </SettingsCard>
      </>
    );
  }
  return (
    <>
      <SectionHeading icon="user-scripts" title="User scripts" />
      <div id="scripts-off" className="mb-6 rounded-md bg-highlight-soft px-3.5 py-3">
        <div className="text-md font-semibold text-highlight-deep">User scripts are off</div>
        <div className="mt-0.5 text-sm text-text">
          {waiting.length
            ? `${waiting.length === 1 ? '1 shim runs' : `${waiting.length} shims run`} code and stay${waiting.length === 1 ? 's' : ''} off until you allow it: ${namesList(waiting)}.`
            : 'Shims that run code stay off until you allow it. Shims that only hide or restyle run either way.'}
        </div>
      </div>
      <SettingsBlock title="Turn them on" icon="user-scripts">
        <SettingsCard>
          <SettingsRow lead={<Step n={1} />} label="Open Shim for Chrome’s Chrome page" control={<Button id="scripts-open" size="sm" variant="primary" onClick={openExtensionPage}><Icon name="external" size={14} />Open</Button>} />
          <SettingsRow lead={<Step n={2} />} label="Turn on “Allow user scripts”" description="On Chrome 135–137, turn on Developer mode instead." />
          <SettingsRow lead={<Step n={3} />} label="Come back here" description="Shims that run code start on each site’s next page load." />
        </SettingsCard>
      </SettingsBlock>
    </>
  );
}

function Step({ n }: { n: number }) {
  return <span className="grid size-8 flex-none place-items-center rounded-full bg-surface-sunken text-md font-semibold text-text-soft">{n}</span>;
}
