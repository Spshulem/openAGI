/**
 * What the app's screens use from the plugin system. Screens import this, never a plugin.
 * Plugins import `@workbench/plugin` (./sdk) instead.
 */
import { type LucideIcon } from 'lucide-react';
import type { Artifact } from '../../../shared/types';
import type { ArtifactDetails, MessageRenderer, PluginScope } from './sdk/types';
export { useSlot, useStartGates, usePlugins, Surface } from './react';
export { slotValues, slotEntries, pluginEnabled, pluginIdEnabled, pluginFields, pluginReach, type SlotEntry } from './registry';
export { useTickets, useTicketStatuses, useTicketsProvider } from './tickets';
export type { LoadState, OfferedTheme, SideloadedPlugin } from './sideload/store';
export type { PluginTheme } from './sideload/themes';
export type { PluginReach } from './registry';
export { DEFAULT_HARNESS, harnessAllowed, harnessEntry, harnessLabel, harnessPlugin, harnessPluginsOn, pickerOptions, transcriptReader, type HarnessOption } from './harnesses';
export type { AppPage, ArtifactRow, BenchPage, HarnessEntry, ItemSectionProps, ItemView, NewItemSettings, PageFormat, PluginDef, PluginScope, ProjectTab, SessionLine, SlotTypes, StartGate, Ticket, TicketChange, TicketStatus, TicketsProvider } from './sdk/types';
/** The icon for an artifact kind: the core's, a plugin's, or a plain document. */
export declare function artifactIcon(kind: string): LucideIcon;
/** A plugin's detail view for an artifact kind, if it has one. */
export declare function artifactDetails(kind: string): ArtifactDetails | undefined;
/**
 * Artifacts a plugin shows in one of its tabs instead of their own (ticket lists): true for
 * those, whether or not the plugin is on.
 */
export declare function opensInPluginTab(kind: string): boolean;
/**
 * Where an artifact a plugin shows in its tab opens (`tickets?list=<id>`), or null when it has
 * no such tab or its plugin is off on the bench.
 */
export declare function artifactTab(artifact: Artifact, scope: PluginScope): string | null;
/** The component for a plugin-written message kind, if any. */
export declare function messageRenderer(kind: string): MessageRenderer | undefined;
/** Who to credit for a system event of this kind ("GitHub"), or null. */
export declare function eventSource(kind: string): string | null;
