import { type ArtifactKind, type MessageRenderer, type PluginDef, type PluginScope, type SlotName, type SlotTypes, type SurfaceName, type SurfaceTypes } from './sdk/types';
import type { ComponentType } from 'react';
import type { FieldDef } from '../../../shared/fields';
/**
 * Where a sideloaded plugin applies, from its installs (`./sideload/reach`): app-wide (just you,
 * or everyone) and on which benches. `rank` orders it among plugins that fill one surface:
 * lower wins, and every sideloaded plugin comes before the built-ins.
 */
export type PluginReach = {
    /** Its app slots and surfaces apply (a `user` or `workspace` install). */
    app: boolean;
    /** The benches its bench slots and surfaces apply on. */
    benches: 'all' | readonly string[];
    /**
     * With `benches: 'all'`: benches it doesn't apply on after all, because each turned off the
     * all-benches install that would reach it (ENG-11551).
     */
    except?: readonly string[];
    rank: number;
};
/**
 * Add a plugin. Its id must be new. Returns a function that removes it again. A sideloaded
 * plugin passes its `reach`; a built-in passes none.
 */
export declare function registerPlugin(def: PluginDef, reach?: PluginReach): () => void;
/** Change where a registered sideloaded plugin applies (its installs changed). */
export declare function setPluginReach(id: string, reach: PluginReach): void;
/** A sideloaded plugin's reach, or undefined for a built-in. */
export declare function pluginReach(id: string): PluginReach | undefined;
/** Every registered plugin, in the order they registered. The same array until one changes. */
export declare function getPlugins(): readonly PluginDef[];
/** Call `listener` whenever a plugin is added or removed. Returns the unsubscribe. */
export declare function subscribePlugins(listener: () => void): () => void;
/**
 * Whether `plugin` is on for a bench: the bench's own setting when it has one, else whether its
 * pack lists the plugin or the plugin is on by default.
 */
export declare function pluginEnabled(plugin: PluginDef, scope: PluginScope): boolean;
/** A sideloaded plugin is on for a bench when one of its installs reaches it. */
export declare function reachesBench(reach: PluginReach, scope: PluginScope): boolean;
/**
 * Whether the plugin with this id is on for a bench. A plugin that isn't registered has no
 * `onByDefault`, so only the bench's switch or its pack turns it on.
 */
export declare function pluginIdEnabled(pluginId: string, scope: PluginScope): boolean;
/** The plugins on for a bench that declare fields, with those fields. */
export declare function pluginFields(scope: PluginScope): {
    plugin: PluginDef;
    fields: FieldDef[];
}[];
/** One plugin's contribution to a slot. */
export type SlotEntry<K extends SlotName> = {
    plugin: PluginDef;
    value: SlotTypes[K];
};
/**
 * What the plugins add to `slot`: built-ins in registration order, then sideloaded plugins by
 * rank. Bench slots take the bench's scope and leave out plugins that are off there; app slots
 * (`settings.group`) take none, and leave out sideloaded plugins installed only on benches. The
 * `harness` slot keeps them: a harness's name and setup help apply wherever it runs, and the
 * pickers leave out the benches it isn't on (`harnessAllowed`).
 */
export declare function slotEntries<K extends SlotName>(slot: K, scope?: PluginScope): SlotEntry<K>[];
/** The values plugins add to `slot`, without who added them. */
export declare function slotValues<K extends SlotName>(slot: K, scope?: PluginScope): SlotTypes[K][];
/** The plugin artifact kind `kind` ("git.pr"), whether or not its plugin is on for the bench. */
export declare function pluginArtifactKind(kind: string): ArtifactKind | undefined;
/** The renderer for a plugin-written message kind, if a plugin has one. */
export declare function pluginMessageRenderer(kind: string): MessageRenderer | undefined;
/** Who to credit for a system event of this kind ("GitHub"), or null when no plugin says. */
export declare function pluginEventSource(kind: string): string | null;
/**
 * The plugin component that fills `surface`, or null for the core's own screen. Bench surfaces
 * take the bench's scope and skip plugins that are off there; app surfaces (`home`) take none.
 * With several, precedence decides: sideloaded plugins by rank (Required, your own, the
 * bench's, the org's Default), then built-ins in registration order.
 */
export declare function surfaceFor<K extends SurfaceName>(surface: K, scope?: PluginScope): ComponentType<SurfaceTypes[K]> | null;
/** Remove every plugin. For tests. */
export declare function resetPluginsForTests(): void;
