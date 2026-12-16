/**
 * What a plugin reads and calls in Workbench. In-process these wrap the app's own hooks and API
 * client, so caching and realtime are shared; a sideloaded plugin will get the same names across
 * a bridge (docs/plugin-system.md).
 */
import type { Api } from '../../../../shared/api';
/** Who's signed in: their user id. */
export { useMe } from '../../lib/auth';
/** Everyone in the workspace, by id. */
export { useProfiles as usePeople } from '../../lib/queries';
/** A project's members. */
export { useItemMembers as useProjectMembers } from '../../lib/queries';
/**
 * Who agents work or review as (Dex, Tess…), from the plugin that keeps them (Review team).
 * `useSpecialists` is the same, by its old name.
 */
export { usePersonas, usePersonas as useSpecialists } from '../../lib/queries';
/** A bench's projects. */
export { useItems } from '../../lib/queries';
/** The open project: its bench, pack, item, artifacts, sessions, people and base path. */
export { useItemContext as useProject } from '../../lib/itemContext';
/** Workbench's API: typed calls named after what they do. */
export declare const rpc: Api;
/** The API, as a hook, for components. */
export declare function useRpc(): Api;
/**
 * Call `fn` whenever a row in `table` changes that this person can see. Returns the unsubscribe.
 * Queries keyed by the table's name refetch on their own; use this for anything else.
 */
export declare function subscribe(table: string, fn: () => void): () => void;
