// Whether a static mutation could make the page request an address: its CSS and, for the inject
// kinds, every attribute that names a resource. It is the one definition of that question, built
// from the inject kinds' strict policy (inject-kinds.ts) and the exact strings the engine emits.
// The Shim browser asks it before delivering a static mutation of an imported shim, and the static
// review asks it to say what the declarative tier would refuse, so the two can't disagree.
import type { Mutation } from './types';
import { cssReachReason, restyleCssBody, untrustedHtmlReason, untrustedNodeReason } from './inject-kinds';
import { compileReshapeCss } from './layout-kinds';

const SHAPE_TRACK_FIELDS = ['columns', 'rows'] as const;

/** Why a static mutation could make the page request an address, or null when it can't. */
export function mutationReachReason(mutation: Mutation): string | null {
  switch (mutation.kind) {
    case 'restyle': {
      // The string the engine will emit, from the engine's own function; a value with no
      // serialisation (not a string or a finite number) refuses the mutation, stored spec or not.
      const body = restyleCssBody(mutation.properties, true);
      // Written as the text of a stylesheet: no character reference is decoded, so the literal is what the browser reads.
      return body === null ? 'a value the engine cannot emit' : cssReachReason(body, 'css-text');
    }
    case 'reshape': {
      if (SHAPE_TRACK_FIELDS.some((f) => mutation[f] !== undefined && typeof mutation[f] !== 'string' && !(typeof mutation[f] === 'number' && Number.isFinite(mutation[f])))) return 'a value the engine cannot emit';
      return cssReachReason(compileReshapeCss(mutation) ?? '', 'css-text');
    }
    case 'inject-element':
      return untrustedNodeReason(mutation.element);
    case 'inject-html':
      return typeof mutation.html === 'string' ? untrustedHtmlReason(mutation.html) : null;
    default:
      return null;
  }
}
