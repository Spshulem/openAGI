import { type WidthRange } from '../lib/width-range';
/**
 * Which width range the window is in: `'wide'`, `'medium'` or `'phone'` (`lib/width-range.ts`).
 * Re-renders only when the window crosses a boundary, not on every resize. Prefer the
 * `phone:` / `medium:` / `wide:` CSS variants for styling; use this when the tree itself differs
 * (a drawer instead of a column, a pushed screen instead of a side pane).
 */
export declare function useWidthRange(): WidthRange;
