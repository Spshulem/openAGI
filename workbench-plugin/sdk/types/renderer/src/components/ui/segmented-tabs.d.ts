import * as React from 'react';
/**
 * Segmented control. Two looks:
 *
 *  • `pill` (default) — rounded-full text tabs. Active is a --surface-hover
 *    fill with --fg-primary; idle is --fg-tertiary lifting to --fg-secondary.
 *    For filter rows and lightweight section switches.
 *  • `switcher` — a boxed group with a raised active pill (--switcher-active
 *    plus a soft shadow). For binary/ternary state: theme pickers, view
 *    toggles, Edit/Preview. Items are icon-only unless they set a label.
 *
 * This is NOT ui/tabs. Tabs owns panels of content and the ARIA-panel
 * machinery that goes with them; this is a compact control that reports a
 * value, like a radio group that looks like a toggle. It still keeps the
 * tablist keys its roles promise: one tab stop, arrows select.
 *
 * Sizes are written `[font-size:13px]!`, not `text-[13px]`. Every item here is
 * a `<button>`, and `modern-normalize` ships `button, input, optgroup, select,
 * textarea { font-size: 100% }` UNLAYERED — unlayered declarations outrank
 * every `@layer`, so a plain utility (which lands in `@layer utilities`) loses
 * and the button falls back to 16px. These tabs rendered at 16px against the
 * 13px this file has always declared; ui/tabs' pill variant only escaped it by
 * already using the `!` form. Same trap, same fix, as ui/input and ui/select.
 */
export interface SegmentItem {
    value: string;
    label?: React.ReactNode;
    icon?: React.ReactNode;
    /** Tooltip text — worth setting on icon-only switcher items. */
    title?: string;
    /** Accessible name when the item renders icon-only. */
    ariaLabel?: string;
    /** Switcher only: show the label only while active, icon-only when idle. */
    activeLabelOnly?: boolean;
}
export interface SegmentedTabsProps {
    variant?: 'pill' | 'switcher';
    /** Switcher only: 28 (compact, e.g. a view toggle) or 32 (e.g. theme). */
    size?: 28 | 32;
    value: string;
    onChange: (value: string) => void;
    items: SegmentItem[];
    /** Names the tablist, so several on one page stay distinguishable. */
    ariaLabel?: string;
    className?: string;
}
export declare function SegmentedTabs({ variant, size, value, onChange, items, ariaLabel, className }: SegmentedTabsProps): React.JSX.Element;
