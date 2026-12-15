import type { FieldValue } from '../fields';
import type { Item, ItemMember } from '../types';
/** Which items `search` looks for: `number` wins over `title`. */
export type ItemSearch = {
    benchId?: string;
    number?: number;
    title?: string;
};
/** Filters for `listRecent`; each is left out when not given. */
export type RecentItemsFilter = {
    benchId?: string;
    stage?: string;
    title?: string;
    ownerId?: string;
};
/** What create_item needs: the item, and its first page. */
export type NewItemArgs = {
    benchId: string;
    title: string;
    type: string;
    stage: string;
    ownerId: string;
    pageTitle: string;
    pageBody: string;
    /** Git packs: the prefix for the item's branch; null otherwise. */
    branchPrefix: string | null;
    /** The repository it builds; left out of the call when undefined (the rpc defaults it to null). */
    repoUrl?: string | null;
    /** A short description of the project. */
    description?: string | null;
    /** Starting values of its bench fields, by field id or key. */
    fields?: Record<string, FieldValue | null>;
};
/** An item's title and lead session, with the pack of its bench (null when the bench isn't visible). */
export type ItemWithPack = Pick<Item, 'title' | 'lead_session_id'> & {
    benches: {
        pack: string;
    } | null;
};
/** An item's id, number and title. */
export type ItemRef = Pick<Item, 'id' | 'number' | 'title'>;
/** Items (projects, deals…) and their members. */
export interface ItemsApi {
    /** Every item the person can see (no order). */
    listAll(): Promise<Item[]>;
    /** One item by its bench and number; null when there's none. */
    findByNumber(benchId: string, number: number): Promise<Item | null>;
    /**
     * Items matching a bench (optional) and a number, or else words in the title (ilike
     * `%title%`), at most `limit`, in no particular order.
     */
    search(match: ItemSearch, limit: number): Promise<Item[]>;
    /**
     * Items newest activity first (updated_at), at most `limit`. `stage` matches with ilike (no
     * wildcards added); `title` matches words in the title (ilike `%title%`).
     */
    listRecent(filter: RecentItemsFilter, limit: number): Promise<Item[]>;
    /** Items someone owns, newest activity first. */
    listOwnedBy(ownerId: string): Promise<Item[]>;
    /** Items by id (no order). */
    listByIds(ids: string[]): Promise<Item[]>;
    /** An item's stage. Throws when not found. */
    getStage(id: string): Promise<string>;
    /** Move an item to a stage. */
    setStage(id: string, stage: string): Promise<void>;
    /** Move an item to a stage; false when no row changed (the person can't edit it). */
    moveStage(id: string, stage: string): Promise<boolean>;
    /** The ids of the people on an item. */
    memberIds(itemId: string): Promise<string[]>;
    /** The people on an item, with their roles. */
    members(itemId: string): Promise<ItemMember[]>;
    /** Create an item with its main page (rpc create_item); returns the new item. */
    create(args: NewItemArgs): Promise<Item>;
    /** An item's shared branch only. Throws when not found. */
    branchOf(id: string): Promise<Pick<Item, 'branch'>>;
    /** An item's title and lead session, with its bench's pack (`benches.pack`). Throws when not found. */
    getWithPack(id: string): Promise<ItemWithPack>;
    /** What the channel router reads of an item: id, title, bench, lead, bench's pack. Throws when not found. */
    getForRouting(id: string): Promise<ItemWithPack & Pick<Item, 'id' | 'bench_id'>>;
    /** Record an item's lead session. */
    setLeadSession(itemId: string, sessionId: string): Promise<void>;
    /** Every item the person can see, newest activity (updated_at) first. */
    listAllRecentFirst(): Promise<Item[]>;
    /** A bench's items, newest activity (updated_at) first. */
    listForBench(benchId: string): Promise<Item[]>;
    /** One item by its bench and number. Throws when there's none (unlike `findByNumber`). */
    getByNumber(benchId: string, number: number): Promise<Item>;
    /** Add someone to an item as a member. */
    addMember(itemId: string, userId: string): Promise<void>;
    /** Change an item's fields; returns the updated item. */
    update(id: string, patch: Partial<Item>): Promise<Item>;
    /** Set the repository an item's work goes to. */
    setRepoUrl(id: string, url: string): Promise<void>;
    /**
     * create_item as the app's New dialog calls it: always with the repository URL, plus whatever
     * extra arguments the pack's providers add, passed through as given (rpc parameter names,
     * e.g. `p_branch_prefix`). Returns the new item.
     */
    createWithExtras(args: Omit<NewItemArgs, 'branchPrefix'> & {
        repoUrl: string | null;
        extra: Record<string, unknown>;
    }): Promise<Item>;
    /** Mark an item seen by you now (rpc mark_item_seen); resolves to what the rpc returns (a timestamp). */
    markSeen(itemId: string): Promise<string | null>;
    /** An item by id (every column). Throws when not found. */
    get(id: string): Promise<Item>;
    /** An item's lead session id; null when it has none or the item isn't found. */
    leadSessionId(id: string): Promise<string | null>;
    /** An item's stage and its bench's pack (benches(pack) join). Throws when not found. */
    getStageAndPack(id: string): Promise<{
        stage: string;
        benches: {
            pack: string;
        } | null;
    }>;
    /** The item on a bench with this external_ref (only id, number, title); null when none. */
    findByExternalRef(benchId: string, ref: string): Promise<ItemRef | null>;
    /** One of these items that is on the bench (only id, number, title); null when none. */
    findOneOnBench(benchId: string, ids: string[]): Promise<ItemRef | null>;
    /** The item on a bench with this number (only id, number, title); null when none. */
    findRefByNumber(benchId: string, number: number): Promise<ItemRef | null>;
    /**
     * A bench's items newest first (created_at), at most `limit`; only number, title, stage,
     * type, external_ref, created_at. `query` matches words in the title (ilike `%query%`).
     */
    listNewestOnBench(benchId: string, opts: {
        query?: string;
        limit: number;
    }): Promise<Pick<Item, 'number' | 'title' | 'stage' | 'type' | 'external_ref' | 'created_at'>[]>;
    /** Set an item's external_ref (unique per bench: throws when another item has it). */
    setExternalRef(id: string, ref: string): Promise<void>;
    /** Delete an item. */
    delete(id: string): Promise<void>;
    /** Record an item's PR (rpc git_record_pr); returns the rpc's boolean. */
    recordPr(args: {
        itemId: string;
        url: string;
        number: number;
        state: string;
        status: string;
        meta: Record<string, unknown>;
        stage: string | null;
    }): Promise<boolean>;
    /** Record a session's merge into the project branch (rpc git_record_merge). */
    recordMerge(args: {
        sessionId: string;
        sha: string;
        commits: number;
        files: string[];
        pushed: boolean;
        stage: string | null;
    }): Promise<void>;
    /**
     * Record PR feedback keys on an item (pr_feedback, ignoring ones already there); returns
     * only the keys that were new.
     */
    recordPrFeedback(itemId: string, keys: string[]): Promise<string[]>;
    /** Who owns an item. Throws when not found. */
    getOwnerId(id: string): Promise<string>;
    /** The id of the item on a bench with exactly this title; null when there's none. */
    findIdByTitle(benchId: string, title: string): Promise<Pick<Item, 'id'> | null>;
    /** An item, every column, with its bench's pack (`benches.pack`). Throws when not found. */
    getWithBenchPack(id: string): Promise<Item & {
        benches: {
            pack: string;
        };
    }>;
}
