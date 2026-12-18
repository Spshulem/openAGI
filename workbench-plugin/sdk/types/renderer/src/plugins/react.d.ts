/**
 * The registry from components: hooks that re-render when a plugin is added or removed, and the
 * `<Surface>` that lets a plugin replace a core screen.
 */
import { type ComponentType } from 'react';
import type { Item } from '../../../shared/types';
import { type SlotEntry } from './registry';
import type { PluginDef, PluginScope, SlotName, StartGate, SurfaceName, SurfaceTypes } from './sdk/types';
/** Every registered plugin; re-renders when one is added or removed. */
export declare function usePlugins(): readonly PluginDef[];
/** What the plugins on this bench add to `slot` (app slots take no scope). */
export declare function useSlot<K extends SlotName>(slot: K, scope?: PluginScope | null): SlotEntry<K>[];
/**
 * The start gates of every registered plugin that has one, for a new session on `item`. Each
 * plugin's hook runs on every render in registration order, told whether it's on for the bench.
 * Built-in plugins register before the first render, so the order holds; a plugin added later
 * takes effect once the screen remounts.
 */
export declare function useStartGates(item: Item | undefined, scope: PluginScope | undefined): StartGate[];
/**
 * A place one plugin fills: the plugin's component when one is on for this bench (or, for an
 * app surface, registered at all), else the core's own `fallback`.
 */
export declare function Surface<K extends SurfaceName>({ name, scope, fallback: Fallback, ...props }: {
    name: K;
    scope?: PluginScope;
    fallback: ComponentType<SurfaceTypes[K]>;
} & SurfaceTypes[K]): React.JSX.Element;
