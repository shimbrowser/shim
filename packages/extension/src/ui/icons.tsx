// Shim for Chrome's icons, a subset of the Shim browser's table: Lucide
// (lucide.dev, ISC), a 24 grid, 1.75 stroke,
// round caps and joins, currentColor. Each Lucide icon is a declarative node
// list rendered here as SVG elements, so no icon is ever parsed from a string.
// The keys are ours: a call site names what the icon means, the table picks
// the glyph. Use 14px in rows and buttons and 16px beside section labels.
import { createElement, type SVGAttributes } from 'react';
import { cn } from './lib/cn';
import {
  ArrowUpDown, Bot, Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, ClipboardPaste, Cloud, Code, Copy, Download, Ellipsis, ExternalLink, File, Globe, GripVertical, Info, KeyRound,
  Layers, Lock, LockOpen, MessageSquare, Plus, Puzzle, RotateCcw, RotateCw, Search, Settings, Shield, Sparkles, Trash, TriangleAlert, Upload, X,
  type IconNode,
} from 'lucide';

const ICON_SHAPES = {
  shims: Layers,
  plus: Plus,
  lock: Lock,
  unlock: LockOpen,
  agent: Bot,
  'user-scripts': Puzzle,
  info: Info,
  search: Search,
  'chevron-down': ChevronDown,
  'chevron-right': ChevronRight,
  'chevron-left': ChevronLeft,
  check: Check,
  file: File,
  globe: Globe,
  code: Code,
  service: Cloud,
  shield: Shield,
  warning: TriangleAlert,
  more: Ellipsis,
  settings: Settings,
  history: RotateCcw,
  reload: RotateCw,
  download: Download,
  upload: Upload,
  trash: Trash,
  key: KeyRound,
  copy: Copy,
  grip: GripVertical,
  'chevron-up': ChevronUp,
  reorder: ArrowUpDown,
  clipboard: ClipboardPaste,
  external: ExternalLink,
  sparkles: Sparkles,
  close: X,
  intent: MessageSquare,
} satisfies Record<string, IconNode>;

export type IconName = keyof typeof ICON_SHAPES;

export const ICON_NAMES = Object.keys(ICON_SHAPES) as IconName[];

export interface IconProps extends Omit<SVGAttributes<SVGSVGElement>, 'children'> {
  name: IconName;
  size?: number;
}

function shapes(node: IconNode) {
  return node.map(([tag, attrs], i) => createElement(tag, { key: i, ...attrs }));
}

/** A stroke icon in the current text colour; decorative unless given an aria-label. */
export function Icon({ name, size = 14, ...props }: IconProps) {
  const labelled = props['aria-label'] !== undefined;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden={labelled ? undefined : true}
      role={labelled ? 'img' : undefined}
      {...props}
    >
      {shapes(ICON_SHAPES[name])}
    </svg>
  );
}

/** The chevron the disclosure controls share (select, combobox, dropdown), heavier for its 12px size. */
export function ChevronIcon({ size = 12, ...props }: Omit<IconProps, 'name'>) {
  return <Icon name="chevron-down" size={size} strokeWidth={2.5} {...props} />;
}

/** The check mark inside a checked checkbox or menu item, heavier for its 12px size. */
export function CheckIcon({ size = 12, ...props }: Omit<IconProps, 'name'>) {
  return <Icon name="check" size={size} strokeWidth={3} {...props} />;
}

// The glyph's side for each text size it stands in for: 0.6 of the size, to the
// nearest quarter step of the spacing scale. Literal classes, so Tailwind finds
// them; no inline style, so it shows on pages whose CSP forbids one.
const SHIM_MARK_SIZES = {
  10: 'size-1.5',
  11: 'size-1.75',
  12: 'size-1.75',
  13: 'size-2',
  14: 'size-2',
  16: 'size-2.5',
  18: 'size-2.75',
  22: 'size-3.25',
  28: 'size-4.25',
  40: 'size-6',
} as const;

export type ShimMarkSize = keyof typeof SHIM_MARK_SIZES;

/** The shim glyph: a rounded square on its corner in the mark's iridescent skin,
 * slowly turning (still under reduced motion). The mark at text size: before the
 * wordmark, inside the magic button, as the assistant's marker. `size` is the
 * text size it stands beside. */
export function ShimMark({ size = 14, className }: { size?: ShimMarkSize; className?: string }) {
  return <span className={cn('shim-glyph', SHIM_MARK_SIZES[size], className)} aria-hidden="true" />;
}

/** Shimmer as the sad, outlined ghost: a crashed tab (14px), a page that
 * didn't load, and a page shims can't run on. One colour, in currentColor; the viewBox is cropped to the mark
 * so a small one stays legible, and the stroke is heavier at small sizes. */
export function SadGhost({ size = 14, className, ...props }: { size?: number; className?: string } & Pick<SVGAttributes<SVGSVGElement>, 'aria-label'>) {
  const labelled = props['aria-label'] !== undefined;
  const small = size < 32;
  return (
    <svg
      viewBox="17 17 66 66"
      width={size}
      height={size}
      className={cn('shrink-0', className)}
      role={labelled ? 'img' : undefined}
      aria-hidden={labelled ? undefined : true}
      {...props}
    >
      <g transform="translate(0,-5.3)" fill="none" stroke="currentColor" strokeWidth={small ? 4.24 : 3} strokeLinecap="round" strokeLinejoin="round">
        <path d="M68.13,55.77 C74.79,59.75 79.29,65.2 80.66,71.3 C77.13,72.68 73.17,72.97 69.03,72.26 C69.52,74.71 69.55,77.12 69.09,79.43 C66.1,79.29 63.14,78.34 60.34,76.67 C59.87,79.9 58.75,82.8 56.97,85.21 C54.22,83.77 51.87,81.54 50,78.7 C48.13,81.54 45.78,83.77 43.03,85.21 C41.25,82.8 40.13,79.9 39.66,76.67 C36.86,78.34 33.9,79.29 30.91,79.43 C30.45,77.12 30.48,74.71 30.97,72.26 C26.83,72.97 22.87,72.68 19.34,71.3 C20.71,65.2 25.21,59.75 31.87,55.77" />
        <path d="M27,45 C27,19 73,19 73,45 C73,57 61,61 50,61 C39,61 27,57 27,45 Z" />
        <g strokeWidth={small ? 3.96 : 2.8}>
          <path d="M36.5,42 Q41,36 46.5,39.5" />
          <path d="M63.5,42 Q59,36 53.5,39.5" />
          <path d="M44.5,52 Q50,47 55.5,52" />
        </g>
      </g>
    </svg>
  );
}
