import type { PluginDef } from './types';
export type * from './types';
/** Declare a plugin. Returns it unchanged, typed. */
export declare function definePlugin(def: PluginDef): PluginDef;
export { SettingsGroup, SettingsRow } from './settings';
/** Which width range the window is in: 'phone', 'medium' or 'wide' (docs/responsive.md). */
export { useWidthRange as useLayout } from '../../hooks/use-width-range';
export type { WidthRange as Layout } from '../../lib/width-range';
/** Opens the page sidebar when it's a drawer (medium and phone); nothing when it's fixed. */
export { SidebarButton } from '../../components/shell/PageSidebar';
/** A session's messages as a chat, the way the Manager's thread and scheduled runs show them. */
export { Thread as SessionChat } from '../../routes/ManagerPage';
export { Composer as SessionComposer } from '../../routes/SessionView';
export { stopSession } from '../../lib/stop';
export { AgentReadinessBanner } from '../../components/harness/AgentReadinessBanner';
export { RoleBadge } from '../../components/wb/labels';
export { useBenchSessions, useBenches, useInbox, useManagerThreads, useMyManager, useResolveInbox } from '../../lib/queries';
export * from './data';
export * from './desktop';
/**
 * A link to an address in the app (`to`, like `/b/build/3/tickets`), and the address's `?search`
 * as `[params, setParams]`, from the app's router: a plugin can't bundle its own.
 */
export { Link, useSearchParams } from 'react-router';
/** Go to an address in the app, like `/b/build/3` (an item's `path`). */
export declare function useGo(): (to: string) => void;
/** A short message in the corner of the window, as the app shows them. */
export declare const notify: {
    success: (message: string) => void;
    error: (message: string) => void;
    info: (message: string) => void;
};
/** A bench's pack, with the patches its plugins make: its stages (the last is done) and nouns. */
export { effectivePack as benchPack } from '../../../../shared/packs';
/** Formatting helpers: "3 hours ago", "2 projects", "14:05", and joining class names. */
export { clock, plural, timeAgo } from '../../lib/format';
export { cn, PROSE } from '../../lib/utils';
/** Agents' glyphs, and tickets as pips and statuses, as the rest of Workbench shows them. */
export { agentKind, specialistKind, ticketPips, TICKET_STATUSES, type AgentKind } from '../../lib/wb';
export { openTickets } from '../../lib/projectArtifacts';
/** A ticket's ID anywhere in Workbench: BLD-14-T3 (the bench's key, the project's and its own number). */
export { ticketRef } from '../../../../shared/refs';
export type { WbStatus } from '../../lib/wb';
/**
 * Plugin storage (ENG-11481): collections, key-value entries, files and settings. A sideloaded
 * plugin's `@workbench/plugin` has these bound to it; here they throw, saying so. Built-ins call
 * `pluginStorage('<id>')`. See ./storage.tsx.
 */
export declare const useCollection: <T extends object = Record<string, unknown>>(name: string, query?: import("./storageCore").CollectionQuery) => import("./storage").LiveCollection<T>, collection: <T extends object = Record<string, unknown>>(name: string, place?: import("./storageCore").StoragePlace) => import("./storageCore").Collection<T>, kv: import("./storageCore").KeyValue, files: import("./storageCore").Files, useKv: <T = unknown>(key: string, opts?: import("./storageCore").KvOptions) => import("./storage").LiveKv<T>, useFiles: (opts?: import("./storageCore").FileOptions & {
    limit?: number;
}) => import("./storage").LiveFiles, useSettings: <T extends Record<string, unknown> = Record<string, unknown>>() => T;
export { pluginStorage, usePlace } from './storage';
export type { Collection, CollectionQuery, FileOptions, Files, Here, KeyValue, KvOptions, LiveCollection, LiveFiles, LiveKv, PluginStorage, StoragePlace, StoredRecord } from './storage';
