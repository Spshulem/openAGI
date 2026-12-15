import { type UseMutationResult, type UseQueryResult } from '@tanstack/react-query';
import type { AgentRole, Bench, Item, Specialist } from '../../../shared/types';
import { VersionConflict } from '../../../shared/api/pages';
import type { Notification } from '../../../shared/api';
import type { BenchChange } from '../../../shared/api/benches';
import type { EntryChangeArgs, FieldChangeArgs, NewEntryArgs, NewFieldArgs } from '../../../shared/api/fields';
import { type BenchField, type FieldValue, type ItemEntry } from '../../../shared/fields';
import type { SetFieldsResult } from '../../../shared/api/fields';
import { type NewItemSettings } from '../plugins';
export { VersionConflict };
export type { Notification };
export declare function useProfiles(): UseQueryResult<Map<string, import("../../../shared/types").Profile>, Error>;
/** When the owner's app or runner last checked in. Polled: profiles aren't pushed over realtime. */
export declare function useRunnerBeat(ownerId: string | undefined): UseQueryResult<string | null, Error>;
export declare function useBenches(): UseQueryResult<Bench[], Error>;
export declare function useBench(slug: string | undefined): {
    error: Error;
    isError: true;
    isPending: false;
    isLoading: false;
    isLoadingError: false;
    isRefetchError: true;
    isSuccess: false;
    isPlaceholderData: false;
    status: "error";
    dataUpdatedAt: number;
    errorUpdatedAt: number;
    failureCount: number;
    failureReason: Error | null;
    errorUpdateCount: number;
    isFetched: boolean;
    isFetchedAfterMount: boolean;
    isFetching: boolean;
    isInitialLoading: boolean;
    isPaused: boolean;
    isRefetching: boolean;
    isStale: boolean;
    isEnabled: boolean;
    refetch: (options?: import("@tanstack/react-query").RefetchOptions) => Promise<import("@tanstack/react-query").QueryObserverResult<Bench[], Error>>;
    fetchStatus: import("@tanstack/react-query").FetchStatus;
    data: Bench | undefined;
} | {
    error: null;
    isError: false;
    isPending: false;
    isLoading: false;
    isLoadingError: false;
    isRefetchError: false;
    isSuccess: true;
    isPlaceholderData: false;
    status: "success";
    dataUpdatedAt: number;
    errorUpdatedAt: number;
    failureCount: number;
    failureReason: Error | null;
    errorUpdateCount: number;
    isFetched: boolean;
    isFetchedAfterMount: boolean;
    isFetching: boolean;
    isInitialLoading: boolean;
    isPaused: boolean;
    isRefetching: boolean;
    isStale: boolean;
    isEnabled: boolean;
    refetch: (options?: import("@tanstack/react-query").RefetchOptions) => Promise<import("@tanstack/react-query").QueryObserverResult<Bench[], Error>>;
    fetchStatus: import("@tanstack/react-query").FetchStatus;
    data: Bench | undefined;
} | {
    error: Error;
    isError: true;
    isPending: false;
    isLoading: false;
    isLoadingError: true;
    isRefetchError: false;
    isSuccess: false;
    isPlaceholderData: false;
    status: "error";
    dataUpdatedAt: number;
    errorUpdatedAt: number;
    failureCount: number;
    failureReason: Error | null;
    errorUpdateCount: number;
    isFetched: boolean;
    isFetchedAfterMount: boolean;
    isFetching: boolean;
    isInitialLoading: boolean;
    isPaused: boolean;
    isRefetching: boolean;
    isStale: boolean;
    isEnabled: boolean;
    refetch: (options?: import("@tanstack/react-query").RefetchOptions) => Promise<import("@tanstack/react-query").QueryObserverResult<Bench[], Error>>;
    fetchStatus: import("@tanstack/react-query").FetchStatus;
    data: Bench | undefined;
} | {
    error: null;
    isError: false;
    isPending: true;
    isLoading: true;
    isLoadingError: false;
    isRefetchError: false;
    isSuccess: false;
    isPlaceholderData: false;
    status: "pending";
    dataUpdatedAt: number;
    errorUpdatedAt: number;
    failureCount: number;
    failureReason: Error | null;
    errorUpdateCount: number;
    isFetched: boolean;
    isFetchedAfterMount: boolean;
    isFetching: boolean;
    isInitialLoading: boolean;
    isPaused: boolean;
    isRefetching: boolean;
    isStale: boolean;
    isEnabled: boolean;
    refetch: (options?: import("@tanstack/react-query").RefetchOptions) => Promise<import("@tanstack/react-query").QueryObserverResult<Bench[], Error>>;
    fetchStatus: import("@tanstack/react-query").FetchStatus;
    data: Bench | undefined;
} | {
    error: null;
    isError: false;
    isPending: true;
    isLoadingError: false;
    isRefetchError: false;
    isSuccess: false;
    isPlaceholderData: false;
    status: "pending";
    dataUpdatedAt: number;
    errorUpdatedAt: number;
    failureCount: number;
    failureReason: Error | null;
    errorUpdateCount: number;
    isFetched: boolean;
    isFetchedAfterMount: boolean;
    isFetching: boolean;
    isLoading: boolean;
    isInitialLoading: boolean;
    isPaused: boolean;
    isRefetching: boolean;
    isStale: boolean;
    isEnabled: boolean;
    refetch: (options?: import("@tanstack/react-query").RefetchOptions) => Promise<import("@tanstack/react-query").QueryObserverResult<Bench[], Error>>;
    fetchStatus: import("@tanstack/react-query").FetchStatus;
    data: Bench | undefined;
} | {
    isError: false;
    error: null;
    isPending: false;
    isLoading: false;
    isLoadingError: false;
    isRefetchError: false;
    isSuccess: true;
    isPlaceholderData: true;
    status: "success";
    dataUpdatedAt: number;
    errorUpdatedAt: number;
    failureCount: number;
    failureReason: Error | null;
    errorUpdateCount: number;
    isFetched: boolean;
    isFetchedAfterMount: boolean;
    isFetching: boolean;
    isInitialLoading: boolean;
    isPaused: boolean;
    isRefetching: boolean;
    isStale: boolean;
    isEnabled: boolean;
    refetch: (options?: import("@tanstack/react-query").RefetchOptions) => Promise<import("@tanstack/react-query").QueryObserverResult<Bench[], Error>>;
    fetchStatus: import("@tanstack/react-query").FetchStatus;
    data: Bench | undefined;
};
export declare function useItems(benchId: string | undefined): UseQueryResult<Item[], Error>;
/** A bench's fields (properties and list sections), hidden ones included, by position. */
export declare function useBenchFields(benchId: string | undefined): UseQueryResult<BenchField[]>;
/**
 * A bench's fields in use: its own and those of plugins on for it (`data`), and every one
 * (`all`, for reordering). Makes missing plugin fields as a side effect, so a plugin's fields
 * appear wherever the bench's fields are shown.
 */
export declare function useBenchFieldsInUse(bench: Bench | undefined): {
    data: BenchField[] | undefined;
    all: BenchField[] | undefined;
    isPending: boolean;
    isLoading: boolean;
};
/** Every list-section entry on an item, by section, newest first unless moved. */
export declare function useItemEntries(itemId: string | undefined): UseQueryResult<ItemEntry[]>;
type BenchFieldMutations = {
    create: UseMutationResult<BenchField, Error, NewFieldArgs>;
    update: UseMutationResult<BenchField, Error, {
        id: string;
        change: FieldChangeArgs;
    }>;
    reorder: UseMutationResult<BenchField[], Error, string[]>;
    remove: UseMutationResult<void, Error, string>;
};
/** Add, change, reorder, hide or delete a bench's fields; refetches its definitions. */
export declare function useBenchFieldMutations(benchId: string | undefined): BenchFieldMutations;
/** Set an item's field values (by field id or key; null clears). */
export declare function useSetItemFields(): UseMutationResult<SetFieldsResult, Error, {
    itemId: string;
    values: Record<string, FieldValue | null>;
}>;
type ItemEntryMutations = {
    add: UseMutationResult<ItemEntry, Error, NewEntryArgs>;
    update: UseMutationResult<ItemEntry, Error, {
        id: string;
        change: EntryChangeArgs;
    }>;
    remove: UseMutationResult<void, Error, string>;
};
/** Add, change and delete entries of an item's list sections. */
export declare function useItemEntryMutations(itemId: string | undefined): ItemEntryMutations;
/**
 * The ids of the people on a bench: the only people its person fields and project members take
 * (the server answers 400 for anyone else).
 */
export declare function useBenchMembers(benchId: string | undefined): UseQueryResult<Set<string>>;
export declare function useItemByNumber(benchId: string | undefined, number: number): UseQueryResult<Item, Error>;
export declare function useItemMembers(itemId: string | undefined): UseQueryResult<import("../../../shared/types").ItemMember[], Error>;
export declare function useAddMember(): UseMutationResult<void, Error, {
    itemId: string;
    userId: string;
}, unknown>;
export declare function useBenchSessions(itemIds: string[]): UseQueryResult<import("../../../shared/api").SessionSummary[], Error>;
export declare function useArtifacts(itemId: string | undefined): UseQueryResult<import("../../../shared/types").Artifact[], Error>;
export declare function useSessions(itemId: string | undefined): UseQueryResult<import("../../../shared/types").Session[], Error>;
/** An item's background jobs: the running ones and the last day's finished ones, newest first. */
export declare function useJobs(itemId: string | undefined): UseQueryResult<import("../../../shared/types").Job[], Error>;
/** Per project on a bench, what's unread for you across its sessions (the sidebar's badges). */
export declare function useBenchUnread(benchId: string | undefined): UseQueryResult<import("../../../shared/api").ItemUnread[], Error>;
export declare function useMarkSessionRead(): UseMutationResult<void, Error, string, unknown>;
export declare function useMessages(sessionId: string | undefined): UseQueryResult<import("../../../shared/types").Message[], Error>;
export declare function useProposedEdits(sessionId: string | undefined): UseQueryResult<import("../../../shared/types").ProposedEdit[], Error>;
export declare function useInbox(): UseQueryResult<import("../../../shared/types").InboxItem[], Error>;
/** Create an item with its page from the pack's template, in one call. */
export declare function useCreateItem(): UseMutationResult<Item, Error, {
    bench: Bench;
    title: string;
    type: string;
    ownerId: string;
    settings: NewItemSettings;
}, unknown>;
/**
 * Change an item's fields, the Details panel's too: `stage` (its status) and `description`;
 * null clears the nullable ones.
 */
export declare function useUpdateItem(): UseMutationResult<Item, Error, {
    id: string;
    patch: Partial<Item>;
}, unknown>;
/** Change a bench's name, key, icon, color or repository; a field left out stays as it is. */
export declare function useUpdateBench(): UseMutationResult<void, Error, {
    id: string;
    change: Partial<BenchChange>;
}>;
export declare function useSaveArtifact(): UseMutationResult<number, Error, {
    artifactId: string;
    body: string;
    expectedVersion: number;
    viaSession?: string;
    editId?: string;
}, unknown>;
export declare function useCreateSession(): UseMutationResult<import("../../../shared/types").Session, Error, {
    itemId: string;
    ownerId: string;
    role: AgentRole;
    title: string;
    targetArtifactId: string | null;
    basePageVersion: number | null;
    itemBranch: string | null;
    ownerHandle: string;
    /** Left out: the server's default (yours, else the bench's). */
    harness?: string | null;
    model?: string | null;
    /** `own`: run it in its own sandbox, made at its first turn (sandboxed runners). */
    sandbox?: "own";
}, unknown>;
export declare function useSendMessage(): UseMutationResult<import("../../../shared/types").Message, Error, {
    sessionId: string;
    me: string;
    text: string;
}, unknown>;
export declare function useDecideEdit(): UseMutationResult<void, Error, {
    id: string;
    status: "rejected" | "stale";
    me: string;
}, unknown>;
export declare function useResolveInbox(): UseMutationResult<void, Error, {
    id: string;
    choice?: string;
}, unknown>;
/**
 * Answer an agent's request to run something (an `approval` message): its session's turn is
 * waiting on this. Only the session's owner can answer. The session view and the chat's
 * approvals dock both answer through here.
 */
export declare function decideApproval(message: {
    id: string;
    body: Record<string, unknown>;
}, decision: 'allow' | 'deny'): Promise<void>;
export declare function markItemSeen(itemId: string): Promise<string | null>;
export declare function useArtifactVersions(artifactId: string | undefined): UseQueryResult<import("../../../shared/types").ArtifactVersion[], Error>;
/** Publish a session's (already merged) draft as the next page version. */
export declare function usePublishPage(): UseMutationResult<number, Error, {
    sessionId: string;
    body: string;
    expectedVersion: number;
    sections: string[];
}, unknown>;
export declare function useRestoreVersion(): UseMutationResult<number, Error, {
    artifactId: string;
    version: number;
}, unknown>;
/** Your Manager threads, most recently active first. */
export declare function useManagerThreads(me: string): UseQueryResult<import("../../../shared/types").Session[], Error>;
/** Start a Manager thread with its first message; resolves to the new thread's id. */
export declare function useStartThread(): UseMutationResult<string, Error, {
    me: string;
    text: string;
}, unknown>;
/** The items inbox rows point at, for their labels and links. */
export declare function useInboxItems(inbox: {
    item_id: string | null;
}[]): Item[];
/** Claims, outcomes, comments and suggestions on a block document's blocks. */
export declare function useBlockNotes(artifactId: string | undefined): UseQueryResult<import("../../../shared/blocks").BlockNote[], Error>;
/** FYI notifications: replies in threads you're in. Newest first. */
export declare function useNotifications(): UseQueryResult<Notification[], Error>;
export declare function useMarkRead(): UseMutationResult<void, Error, string[], unknown>;
export declare function useSpecialists(): UseQueryResult<Specialist[], Error>;
export declare function useSaveSpecialist(): UseMutationResult<string, Error, Partial<Specialist>, unknown>;
export declare function useDeleteSpecialist(): UseMutationResult<void, Error, string, unknown>;
/** The item's review loops, newest first. */
export declare function useReviews(itemId: string | undefined): UseQueryResult<import("../../../shared/types").Review[], Error>;
/** Whether I may change a bench's settings: a bench admin there, or a workspace admin. */
export declare function useCanManageBench(benchId: string | undefined): boolean;
/** Switch a built-in plugin on or off for a bench, or reset it to the pack's default. */
export declare function useBenchPluginSwitch(benchId: string): {
    set: UseMutationResult<void, Error, {
        pluginId: string;
        enabled: boolean;
    }>;
    reset: UseMutationResult<void, Error, string>;
};
