import type { Artifact, ArtifactVersion, ProposedEdit } from '../types';
import type { BlockNote } from '../blocks';
/** What save_blocks takes. Optional parts are left out of the call when undefined. */
export type SaveBlocksArgs = {
    artifactId: string;
    blocks: unknown[];
    /** The document as markdown (the page's body_md). */
    body: string;
    expectedVersion: number;
    viaSession?: string;
    /** Changed block ids, section ids and section names (see changeSummary). */
    changed?: string[];
    sections?: string[];
    names?: string[];
    /** Section heading id → owner, for sections this save adds. */
    owners?: Record<string, string>;
};
/** A new artifact row; the backend fills id, version and timestamps. */
export type NewArtifact = Pick<Artifact, 'item_id' | 'kind' | 'title'> & Partial<Pick<Artifact, 'url' | 'meta' | 'updated_by' | 'body_md' | 'is_main' | 'status' | 'blocks' | 'updated_via_session'>>;
/** A page save expected a version the page has moved on from; `current` is its version now. */
export declare class VersionConflict extends Error {
    current: number;
    constructor(current: number);
}
/** An artifact row an agent adds: item, kind and title, plus whichever fields it starts with. */
export type AgentArtifactRow = Pick<Artifact, 'item_id' | 'kind' | 'title'> & Partial<Pick<Artifact, 'body_md' | 'blocks' | 'url' | 'meta' | 'updated_by' | 'updated_via_session'>>;
/** An uploaded file on an item, as listed (see `listFiles`). */
export type ArtifactFile = {
    title: string;
    meta: {
        path: string;
        size?: number;
    };
    updated_at: string;
};
/** Pages and other artifacts: bodies, blocks, versions, proposed edits, block notes. */
export interface PagesApi {
    /** One artifact, every column. Throws when it isn't there. */
    get(id: string): Promise<Artifact>;
    /** Only a block document's blocks, version and section owners. Throws when it isn't there. */
    getBlockState(id: string): Promise<Pick<Artifact, 'blocks' | 'version' | 'block_owners'>>;
    /**
     * Save a block document as its next version (rpc save_blocks); returns the new version.
     * Throws an Error whose message contains `version_conflict` when the page moved on from
     * `expectedVersion`.
     */
    saveBlocks(args: SaveBlocksArgs): Promise<number>;
    /** Set who owns each section of a block document (replaces the whole map). */
    setBlockOwners(id: string, owners: Record<string, string>): Promise<void>;
    /** Add an artifact (a link, an uploaded file…) to an item. */
    create(artifact: NewArtifact): Promise<void>;
    /** Take an artifact off its item (status `removed`; the row stays). */
    markRemoved(id: string): Promise<void>;
    /** A page's versions, newest first. */
    listVersions(artifactId: string): Promise<ArtifactVersion[]>;
    /** The body of one version of a page. Throws when there's no such version. */
    getVersionBody(artifactId: string, version: number): Promise<string>;
    /** Decide block notes (accept, resolve, decline…): sets status, decided_by and updated_at now. */
    decideBlockNotes(ids: string[], status: BlockNote['status'], by: string): Promise<void>;
    /**
     * The artifacts of these items, only the columns id, item_id, kind, title, status, is_main,
     * updated_at, version (for a bench's list). No order.
     */
    listSummariesForItems(itemIds: string[]): Promise<Artifact[]>;
    /** An item's artifacts, the main page first, then oldest first. */
    listForItem(itemId: string): Promise<Artifact[]>;
    /** The edits agents proposed in a session. */
    listProposedEdits(sessionId: string): Promise<ProposedEdit[]>;
    /** Reject a proposed edit, or mark it stale, as this person, now. */
    decideEdit(id: string, status: 'rejected' | 'stale', by: string): Promise<void>;
    /** Claims, outcomes, comments and suggestions on a block document's blocks, oldest first. */
    listBlockNotes(artifactId: string): Promise<BlockNote[]>;
    /** Add a page to an item (rpc create_page); returns it. */
    createPage(args: {
        itemId: string;
        title: string;
        body: string;
        meta: Record<string, unknown>;
    }): Promise<Artifact>;
    /**
     * Save a page's body (rpc save_artifact_body), as a person or through a session / proposed
     * edit; resolves to the new version. Throws `VersionConflict` when the page moved on.
     */
    saveBody(args: {
        artifactId: string;
        body: string;
        expectedVersion: number;
        viaSession: string | null;
        editId: string | null;
    }): Promise<number>;
    /**
     * Publish a session's (already merged) draft as the page's next version (rpc
     * publish_session_page); resolves to the new version. Throws `VersionConflict` when the page
     * moved on.
     */
    publishSessionDraft(args: {
        sessionId: string;
        body: string;
        expectedVersion: number;
        sections: string[];
    }): Promise<number>;
    /** Make an old version the page's current one (rpc restore_page_version); resolves to the new version. */
    restoreVersion(artifactId: string, version: number): Promise<number>;
    /** Keep or discard a proposed artifact (rpc decide_artifact). */
    decideArtifact(artifactId: string, keep: boolean): Promise<void>;
    /** A page's title only. Throws when not found. */
    getTitle(id: string): Promise<Pick<Artifact, 'title'>>;
    /** A page's open block notes (status 'open'), oldest first. */
    listOpenNotes(artifactId: string): Promise<BlockNote[]>;
    /** Add block notes (suggestions, comments…). */
    addNotes(notes: Partial<BlockNote>[]): Promise<void>;
    /** Every artifact on an item, in no particular order (`listForItem` orders them). */
    listForItemUnordered(itemId: string): Promise<Artifact[]>;
    /** An item's pages and saved assets, the main page first. */
    listDocuments(itemId: string): Promise<Artifact[]>;
    /** An item's pages (kind 'page'), unordered. */
    listPages(itemId: string): Promise<Artifact[]>;
    /** An item's saved assets (kind 'asset'), unordered. */
    listAssets(itemId: string): Promise<Artifact[]>;
    /** An item's task lists (artifacts of kind 'tasks'), oldest first. */
    listTaskLists(itemId: string): Promise<Artifact[]>;
    /**
     * An item's uploaded files (kind 'file') that weren't removed: only title, meta (with the
     * storage path) and updated_at.
     */
    listFiles(itemId: string): Promise<ArtifactFile[]>;
    /**
     * The ids of an item's pages whose title matches `title` case-insensitively (ilike, so `%`
     * and `_` in it are wildcards).
     */
    pageIdsTitled(itemId: string, title: string): Promise<string[]>;
    /** The link artifact with this url on an item, unless removed (only its id); null when none. */
    findLink(itemId: string, url: string): Promise<{
        id: string;
    } | null>;
    /** Add a link artifact to an item. */
    addLink(row: Omit<AgentArtifactRow, 'kind'>): Promise<void>;
    /** Add an artifact (a task list, an asset, a document…); returns its id. */
    addArtifact(row: AgentArtifactRow): Promise<string>;
    /** Save a new version of an asset: its body, version, meta and who changed it. */
    updateAsset(id: string, patch: Pick<Artifact, 'body_md' | 'version' | 'meta' | 'updated_by' | 'updated_via_session' | 'updated_at'>): Promise<void>;
    /** An item's PR artifact (kind 'git.pr'), only item_id and url. Throws unless there's exactly one. */
    getPrArtifact(itemId: string): Promise<Pick<Artifact, 'item_id' | 'url'>>;
    /** A saved HTML artifact's (kind 'asset') body; null when there's no such asset. */
    getAssetBody(id: string): Promise<string | null>;
    /** An item's saved assets, links and files (only title, meta, status, kind, url), unordered. */
    listSaved(itemId: string): Promise<Pick<Artifact, 'title' | 'meta' | 'status' | 'kind' | 'url'>[]>;
    /** An item's main page (is_main), every column. Throws when it has none. */
    getMain(itemId: string): Promise<Artifact>;
    /** The url of an item's PR artifact (kind 'git.pr'); null when it has none. */
    prUrl(itemId: string): Promise<string | null>;
    /** Every PR artifact (kind 'git.pr') that has a url: only item_id, url and meta. */
    listPrs(): Promise<Pick<Artifact, 'item_id' | 'url' | 'meta'>[]>;
    /** The item ids of link artifacts whose meta.external_ref is `ref`. */
    itemIdsLinkedToRef(ref: string): Promise<string[]>;
    /** An item's main page (is_main): only its id and version. Throws when it has none. */
    getMainVersion(itemId: string): Promise<Pick<Artifact, 'id' | 'version'>>;
    /** An item's main page: only its id and version; null when it has none (`getMainVersion` throws). */
    findMainVersion(itemId: string): Promise<Pick<Artifact, 'id' | 'version'> | null>;
}
