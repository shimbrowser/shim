// About: the version, what Shim for Chrome is, and where to read more.

import { Button } from '../ui/components/button';
import { Icon } from '../ui/icons';
import { LINKS } from '../ui/model';
import { Logo, SettingsCard, SettingsRow } from '../ui/parts';
import { SectionHeading } from './shell';

const open = (url: string) => (): void => { void chrome.tabs.create({ url }); };

export function AboutPage() {
  const version = chrome.runtime.getManifest().version;
  return (
    <>
      <SectionHeading icon="info" title="About" />
      <div className="mb-6 flex items-center gap-4 rounded-lg border border-border bg-surface-raised p-4.5">
        <Logo className="size-10" />
        <div className="min-w-0 flex-1">
          <div className="text-lg font-semibold">Shim for Chrome</div>
          <div id="about-version" className="text-md text-text-soft">Version {version} (beta)</div>
          <div className="mt-1 text-md text-text-soft">Runs shims made in the Shim browser or with Claude Code.</div>
        </div>
        <Button variant="ghost" size="sm" onClick={open(LINKS.releases)}>Release notes</Button>
      </div>
      <SettingsCard>
        <SettingsRow icon="info" label="Help and setup guide" control={<Button variant="icon" size="icon-sm" aria-label="Open the help and setup guide" onClick={open(LINKS.help)}><Icon name="external" size={14} /></Button>} />
        <SettingsRow icon="code" label="Source on GitHub" control={<Button variant="icon" size="icon-sm" aria-label="Open the source on GitHub" onClick={open(LINKS.source)}><Icon name="external" size={14} /></Button>} />
      </SettingsCard>
    </>
  );
}
