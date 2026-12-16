import type { Message, Session, SessionStatus, SessionThread } from '../types';
import type { ItemUnread } from './server-types/ItemUnread';
export type { ItemUnread };
/** A new session: its owner, role and title, plus whichever columns it starts with. */
export type NewSession = Pick<Session, 'owner_id' | 'agent_role' | 'title'> & {
    item_id: string | null;
} & Partial<Pick<Session, 'scope' | 'schedule_id' | 'status' | 'target_artifact_id' | 'base_page_version' | 'branch' | 'spawned_by' | 'specialist_id' | 'harness' | 'model' | 'sandbox'>>;
/** A session the runner is running a turn for, with its item and bench (only what it shows). */
export type RunningSessionRow = Pick<Session, 'id' | 'title' | 'scope' | 'status' | 'status_note' | 'owner_id'> & {
    items: {
        number: number;
        title: string;
        benches: {
            key: string;
            slug: string;
        } | null;
    } | null;
};
/** A session as a bench's list shows it (only these columns). */
export type SessionSummary = Pick<Session, 'id' | 'item_id' | 'status' | 'owner_id' | 'title' | 'ahead' | 'draft_changed' | 'updated_at' | 'status_note' | 'specialist_id' | 'spawned_by' | 'agent_role' | 'merged_at' | 'status_at'>;
/** What the channel router reads of an item's sessions. */
export type RoutingSessionRow = Pick<Session, 'id' | 'title' | 'owner_id' | 'agent_role' | 'status' | 'status_note' | 'updated_at' | 'specialist_id'>;
/** A teammate's session as the team snapshot and notices read it. */
export type TeamSessionRow = Pick<Session, 'id' | 'owner_id' | 'title' | 'status' | 'status_note' | 'status_files' | 'base_page_version' | 'ahead' | 'dirty' | 'draft_changed' | 'merged_at' | 'runner_heartbeat_at' | 'waiting_on'>;
/** Agent sessions and their messages: turns, leases, threads. */
export interface SessionsApi {
    /** A session, every column. Throws when not found. */
    get(id: string): Promise<Session>;
    /** Only the item_id and scope of a session; null when not found. */
    getItemAndScope(id: string): Promise<Pick<Session, 'item_id' | 'scope'> | null>;
    /** Set a session's status; with `note`, its status line too. */
    setStatus(id: string, status: SessionStatus, note?: string): Promise<void>;
    /** Back to idle, only if the session is in error now. */
    clearError(id: string): Promise<void>;
    /** Mark a turn started (status working) and save `patch` on the session in the same write. */
    beginTurn(id: string, patch: Partial<Session>): Promise<void>;
    rename(id: string, title: string): Promise<void>;
    /** Remember the agent SDK's transcript id, so later turns resume it. */
    setSdkSessionId(id: string, sdkSessionId: string): Promise<void>;
    /**
     * Run a session on another harness and model (null: the harness's default). Switching
     * harness forgets the old one's session id.
     */
    setHarness(id: string, harness: string, model: string | null): Promise<void>;
    /** A person's sessions that say working or waiting (only id, run_by, run_lease_until). */
    listRunningOwnedBy(ownerId: string): Promise<Pick<Session, 'id' | 'run_by' | 'run_lease_until'>[]>;
    /** Ids of every session a person owns. */
    listIdsOwnedBy(ownerId: string): Promise<string[]>;
    /**
     * Ids of item sessions owned by someone not in `excludeOwners` whose own heartbeat is missing
     * or older than `staleBefore` (failover candidates).
     */
    listStaleItemSessionIds(excludeOwners: string[], staleBefore: string): Promise<string[]>;
    /** What the runner shows for the turns it runs: the sessions with their item and bench. */
    listRunningSummaries(ids: string[]): Promise<RunningSessionRow[]>;
    /** An owner's sessions on an item that draft one document, with how many messages each has. */
    listDraftingSessions(itemId: string, artifactId: string, ownerId: string): Promise<{
        id: string;
        messages: number;
    }[]>;
    /** Claim a user message's turn (rpc claim_turn): 'ok' when this machine runs it. */
    claimTurn(messageId: string, afterSeconds: number): Promise<string | null>;
    /** Free a session's run lease (rpc release_lease). */
    releaseLease(sessionId: string): Promise<void>;
    /** Extend a session's run lease (rpc renew_lease). */
    renewLease(sessionId: string): Promise<void>;
    /** Put back turns whose lease ran out mid-way (rpc recover_leases). */
    recoverLeases(): Promise<void>;
    /** Undelivered user messages in these sessions, oldest first. */
    listQueuedMessages(sessionIds: string[]): Promise<Message[]>;
    /** Undelivered user messages sent from the channel (body.via 'channel'), oldest first. */
    listQueuedChannelMessages(sessionIds: string[]): Promise<Message[]>;
    /** The last `limit` text messages from people and agents before `before`, newest first. */
    listRecentConversation(sessionId: string, before: string, limit: number): Promise<Pick<Message, 'author_type' | 'author_id' | 'body' | 'ran_by' | 'created_at'>[]>;
    /** Add a system note to a session. */
    addSystemMessage(sessionId: string, text: string): Promise<void>;
    /** Add a message from an agent; returns its id. */
    addAgentMessage(sessionId: string, authorId: string, kind: Message['kind'], body: Record<string, unknown>): Promise<string>;
    /** Queue a text message from a person (undelivered, so a runner picks it up). */
    queueUserMessage(sessionId: string, authorId: string, text: string): Promise<void>;
    /** A message's body. Throws when not found. */
    getMessageBody(id: string): Promise<Message['body']>;
    /** Replace a message's body. */
    setMessageBody(id: string, body: Record<string, unknown>): Promise<void>;
    /** Put a message back in the queue (delivered false). */
    markUndelivered(messageId: string): Promise<void>;
    /** A session's title only. Throws when not found. */
    getTitle(id: string): Promise<string>;
    /** A session's status only; null when not found. */
    getStatus(id: string): Promise<SessionStatus | null>;
    /** A session's id and owner only. Throws when not found. */
    getOwner(id: string): Promise<Pick<Session, 'id' | 'owner_id'>>;
    /** A session's id, title, owner and spawned_by only. Throws when not found. */
    getRequester(id: string): Promise<Pick<Session, 'id' | 'title' | 'owner_id' | 'spawned_by'>>;
    /** A session's id, owner and status only; null when not found. */
    findRunState(id: string): Promise<Pick<Session, 'id' | 'owner_id' | 'status'> | null>;
    /**
     * An item's first session that isn't a reviewer (oldest by created_at): id, owner and
     * status only; null when there's none.
     */
    firstWorkerOnItem(itemId: string): Promise<Pick<Session, 'id' | 'owner_id' | 'status'> | null>;
    /** Every session on an item, every column (no order). */
    listForItem(itemId: string): Promise<Session[]>;
    /** The ids of every session on an item (no order). */
    listIdsForItem(itemId: string): Promise<string[]>;
    /** Make a session; resolves to its id. Columns not given take their defaults. */
    create(row: NewSession): Promise<string>;
    /** Set (or clear, with null) what a session's agent is waiting on. */
    setWaitingOn(id: string, waitingOn: Session['waiting_on']): Promise<void>;
    /** Save a session's git counts (commits ahead, uncommitted files). */
    setGitCounts(id: string, counts: Pick<Session, 'ahead' | 'dirty'>): Promise<void>;
    /** Queue a message from a person with this body (undelivered, so a runner picks it up). */
    queueUserBody(sessionId: string, authorId: string, body: Record<string, unknown>): Promise<void>;
    /** Add a system message of kind 'git' (a merge or PR result) to a session. */
    addGitMessage(sessionId: string, body: Record<string, unknown>): Promise<void>;
    /** The sessions on these items, only what a bench's list shows (see `SessionSummary`). No order. */
    listSummariesForItems(itemIds: string[]): Promise<SessionSummary[]>;
    /** An item's sessions, every column, oldest first (`listForItem` has no order). */
    listForItemOldestFirst(itemId: string): Promise<Session[]>;
    /** A person's Manager threads, newest activity first, at most 50. */
    listManagerThreads(ownerId: string): Promise<Session[]>;
    /** Make a session (an item's, or a Manager thread); returns the whole new row (`create` returns its id). */
    createAndGet(row: NewSession): Promise<Session>;
    /** Per session on an item: its last message and what's unread for you (rpc session_threads). */
    threads(itemId: string): Promise<SessionThread[]>;
    /** Per project on a bench with anything unread for you, the count summed over its sessions. */
    unreadForBench(benchId: string): Promise<ItemUnread[]>;
    /** Mark a session read up to now, for you (rpc mark_session_read). */
    markRead(sessionId: string): Promise<void>;
    /** A session's messages, oldest first. */
    listMessages(sessionId: string): Promise<Message[]>;
    /** An agent's messages in a session after `since`, newest first, at most 40 (its live steps). */
    listAgentStepsSince(sessionId: string, since: string): Promise<Message[]>;
    /** Send a text message from a person (undelivered, so a runner picks it up); returns the new row. */
    sendUserMessage(sessionId: string, authorId: string, text: string, meta?: Record<string, unknown>): Promise<Message>;
    /**
     * Runs of these schedules, newest first, at most 100; only id, status, created_at,
     * updated_at and schedule_id.
     */
    listScheduleRuns(scheduleIds: string[]): Promise<Pick<Session, 'id' | 'status' | 'created_at' | 'updated_at' | 'schedule_id'>[]>;
    /** Wake a session's agent with a text (rpc wake_session). */
    wake(sessionId: string, text: string): Promise<void>;
    /**
     * Stop the running turn (the owner only), on whichever runner runs it. Throws when nothing
     * runs or no runner is online to stop it.
     */
    interrupt(sessionId: string): Promise<void>;
    /** Only a session's id and specialist. Throws when not found. */
    getSpecialistId(id: string): Promise<Pick<Session, 'id' | 'specialist_id'>>;
    /** Only a session's title and files. Throws when not found. */
    getTitleAndFiles(id: string): Promise<Pick<Session, 'title' | 'status_files'>>;
    /** Only a session's files (status_files). Throws when not found. */
    getFiles(id: string): Promise<Pick<Session, 'status_files'>>;
    /** Replace the files a session says it changes (status_files). */
    setFiles(id: string, files: string[]): Promise<void>;
    /** Every session on an item (any scope): only id and title, unordered. */
    listTitlesForItem(itemId: string): Promise<Pick<Session, 'id' | 'title'>[]>;
    /** Every session on an item (any scope): only id, owner_id, title and status, unordered. */
    listOwnersForItem(itemId: string): Promise<Pick<Session, 'id' | 'owner_id' | 'title' | 'status'>[]>;
    /** An item's item-scope sessions, what the channel router reads of them, latest activity first. */
    listForRouting(itemId: string): Promise<RoutingSessionRow[]>;
    /** An item's item-scope sessions (only id, title, owner_id, updated_at), latest activity first. */
    listForMentions(itemId: string): Promise<Pick<Session, 'id' | 'title' | 'owner_id' | 'updated_at'>[]>;
    /** An item's item-scope sessions other than `exceptId`, as team rows, latest activity first. */
    listTeam(itemId: string, exceptId: string): Promise<TeamSessionRow[]>;
    /**
     * An item's item-scope sessions other than `exceptId`, active after `since`, whose
     * status_files overlap `files` (only id, owner_id, title, status_files).
     */
    listRecentTouching(itemId: string, exceptId: string, since: string, files: string[]): Promise<Pick<Session, 'id' | 'owner_id' | 'title' | 'status_files'>[]>;
    /** A session, every column; null when not found (or not visible). */
    findById(id: string): Promise<Session | null>;
    /** A session's page draft and the version it started from (only those). Throws when not found. */
    getDraft(id: string): Promise<Pick<Session, 'page_draft' | 'draft_base_version'>>;
    /** Save a session's page draft, the version it's based on, and the sections it changed. */
    saveDraft(id: string, draft: Pick<Session, 'page_draft' | 'draft_base_version' | 'draft_changed'>): Promise<void>;
    /**
     * The session that most recently touched its draft of a document (has a page_draft):
     * title, page_draft, draft_changed and updated_at only. Zero or one rows.
     */
    latestDraftOf(artifactId: string): Promise<Pick<Session, 'title' | 'page_draft' | 'draft_changed' | 'updated_at'>[]>;
    /** Set a session's one-line status note (status_at becomes now). */
    setStatusNote(id: string, note: string): Promise<void>;
    /** Item sessions working or waiting right now, newest activity first. */
    listLive(): Promise<Session[]>;
    /** An item's sessions, newest activity first, at most `limit`. */
    listRecentForItem(itemId: string, limit: number): Promise<Session[]>;
    /** A person's item sessions active since `since`, newest activity first, at most `limit`. */
    listRecentForOwner(ownerId: string, since: string, limit: number): Promise<Session[]>;
    /** The body of the last message a person sent in a session; null when there's none. */
    lastUserMessageBody(sessionId: string): Promise<Message['body'] | null>;
    /** A session's messages of these kinds, newest first, at most `limit`. */
    listLatestMessages(sessionId: string, kinds: Message['kind'][], limit: number): Promise<Message[]>;
    /** Add messages from an agent to a session, in one write. */
    addAgentMessages(sessionId: string, authorId: string, messages: {
        kind: Message['kind'];
        body: Record<string, unknown>;
    }[]): Promise<void>;
    /** A session's approval cards (kind 'approval'), decided or not: only id and body. No order. */
    listApprovals(sessionId: string): Promise<Pick<Message, 'id' | 'body'>[]>;
    /** Every message in a session, oldest first: only author_type, kind and body. */
    listMessageBodies(sessionId: string): Promise<Pick<Message, 'author_type' | 'kind' | 'body'>[]>;
    /** A session's last `limit` messages, newest first: only author_type, kind and body. */
    listRecentMessageBodies(sessionId: string, limit: number): Promise<Pick<Message, 'author_type' | 'kind' | 'body'>[]>;
    /** The body of the agent's last text message in a session; null when it has none. */
    lastAgentReply(sessionId: string): Promise<Message['body'] | null>;
    /** Attach an imported or switched harness session id, harness, and model to a session. */
    setHarnessSession(id: string, patch: {
        harness?: string;
        model?: string | null;
        harness_session_id?: string | null;
    }): Promise<void>;
    /**
     * Seed historical conversation turns into an imported session (`delivered: true` so the runner
     * never re-triggers turns for past user messages).
     */
    seedHistoryMessages(sessionId: string, messages: {
        author_type: 'user' | 'agent' | 'system';
        author_id: string | null;
        text: string;
    }[]): Promise<void>;
}
