import type { BenchColor } from './benchColors';
import type { FieldValue } from './fields';
import type { PackPatch } from './api/server-types/PackPatch';
export type { BenchField, FieldValue, ItemEntry } from './fields';
export type Profile = {
    id: string;
    name: string;
    initials: string;
    github_login: string | null;
    avatar_url: string | null;
    /** Last beat from any of this person's apps or runners; null once they all stopped. */
    runner_heartbeat_at?: string | null;
    /** Notices that would ask "Catch up?" start the catch-up turn instead. */
    auto_catch_up?: boolean;
    /**
     * This person's own harness for new sessions on every bench, over the bench's; null uses
     * the bench's.
     */
    default_harness?: string | null;
    /** The model that goes with it; null for the harness's default. */
    default_model?: string | null;
    /** Changes workspace settings and manages every bench. Separate from bench roles. */
    workspace_admin?: boolean;
};
export type Bench = {
    id: string;
    slug: string;
    name: string;
    /** Short and upper case, like Linear's team keys: its projects are BLD-14. */
    key: string;
    icon: string;
    /** Its avatar's color: one of `BENCH_COLORS` (shared/benchColors). */
    color: BenchColor;
    /** The pack this bench is an instance of (see shared/packs). */
    pack: string;
    /** Git provider: the bench's default repository and the branch items ship into. */
    repo_url: string | null;
    default_branch: string;
    position: number;
    /** When it was made (the server sends it; optional for older fixtures). */
    created_at?: string;
    /** The harness new sessions run on unless their owner set their own (absent: `claude`). */
    default_harness?: string;
    /** The model they run with; null for the harness's default. */
    default_model?: string | null;
    /** What its items are called ("case"); null: the pack's. Read it with `itemNoun(bench)`. */
    item_noun?: string | null;
    /** Plural ("cases"); null: the singular + "s". */
    item_noun_plural?: string | null;
    /**
     * The bench's own built-in plugin switches, by plugin id: only the plugins it changed. With no
     * entry a plugin follows the pack. Read it with `pluginEnabled` (shared/plugins).
     */
    plugins?: Record<string, BenchPluginSetting>;
    /**
     * Sideloaded plugins' patches to its pack, in the order they apply. Read the bench's pack
     * with `effectivePack(bench)` (shared/packPatch), which merges them in.
     */
    pack_patches?: PackPatch[];
};
/** A bench's own switch for one built-in plugin (`Bench.plugins`). */
export type BenchPluginSetting = {
    enabled: boolean;
    /** The plugin's own settings for this bench. */
    settings: Record<string, unknown>;
};
export type Item = {
    id: string;
    bench_id: string;
    /** The project's lead agent session: opens the channel, owns the spec, the build and the PR. */
    lead_session_id?: string | null;
    number: number;
    title: string;
    type: string;
    stage: string;
    owner_id: string;
    /** Git provider: the item's shared branch, when its pack uses git. */
    branch: string | null;
    /** Git provider: the repository it builds (its origin address, or a local path). */
    repo_url: string | null;
    /** Where it came from outside Workbench (an Intercom conversation id); unique per bench. */
    external_ref?: string | null;
    /** A short description of the project; null when it has none. */
    description?: string | null;
    /**
     * Its bench fields' stored values, by field id (bound fields read their column instead):
     * read one with `fieldValue(item, field)` from shared/fields.
     */
    fields?: Record<string, FieldValue>;
    created_by: string;
    created_at: string;
    updated_at: string;
};
/** A long command an agent handed to the runner (start_job), with its progress. */
export type Job = {
    id: string;
    session_id: string;
    item_id: string | null;
    owner_id: string;
    label: string;
    command: string;
    status: 'running' | 'passed' | 'failed' | 'stopped';
    exit_code: number | null;
    /** The last lines of its output, refreshed while it runs. */
    tail: string;
    log_path: string | null;
    pid: number | null;
    started_at: string;
    ended_at: string | null;
};
/** An agent that runs on an interval for a bench, on its owner's app. */
export type Schedule = {
    id: string;
    bench_id: string;
    item_id: string | null;
    owner_id: string;
    title: string;
    /** What the agent does each run. */
    prompt: string;
    every_minutes: number;
    enabled: boolean;
    next_run_at: string;
    last_run_at: string | null;
    last_session_id: string | null;
    created_at: string;
    updated_at: string;
    /**
     * Where its runs work on a runner with sandboxes: 'fresh' (a sandbox of their own, destroyed
     * when the run ends; the default) or 'project' (the project's sandbox; schedules on a project).
     */
    sandbox?: 'fresh' | 'project';
};
export type ItemMember = {
    item_id: string;
    user_id: string;
    role: 'owner' | 'member' | 'watcher';
};
/** 'page' is the item's main page; other kinds are "<provider>.<thing>", e.g. "git.pr". */
export type ArtifactKind = string;
export type Artifact = {
    id: string;
    item_id: string;
    kind: ArtifactKind;
    title: string;
    is_main: boolean;
    body_md: string | null;
    version: number;
    status: string | null;
    url: string | null;
    meta: Record<string, unknown>;
    updated_by: string | null;
    updated_via_session: string | null;
    updated_at: string;
    /** A block document (BlockNote blocks with stable ids); null for a markdown page. */
    blocks?: unknown[] | null;
    /** Section heading id → the person who owns that section. */
    block_owners?: Record<string, string>;
};
/** A pack agent id (see shared/packs). */
export type AgentRole = string;
export type SessionStatus = 'idle' | 'working' | 'waiting' | 'done' | 'error';
export type Session = {
    id: string;
    /** The lead session that started this one as a helper (a builder on a task). */
    spawned_by?: string | null;
    /** The specialist this session works as (Dex building a design task), not reviewing. */
    specialist_id?: string | null;
    /** Null for Manager threads (scope 'manager'), which sit above every bench. */
    item_id: string;
    scope: 'item' | 'manager' | 'schedule';
    /** A scheduled run (scope 'schedule'): the schedule it ran for. */
    schedule_id?: string | null;
    owner_id: string;
    agent_role: AgentRole;
    title: string;
    target_artifact_id: string | null;
    status: SessionStatus;
    /**
     * The harness the session runs on: `claude`, `codex` or `acp:<name>`. Absent means
     * `claude`.
     */
    harness?: string;
    /** The harness's model; null (or absent) for the harness's default. */
    model?: string | null;
    /** The harness's own session id, to resume with the agent's memory (the Workbench server only). */
    harness_session_id?: string | null;
    /**
     * The same value as `harness_session_id`, under its old name. Deprecated: kept until the
     * TypeScript runner is replaced.
     */
    sdk_session_id: string | null;
    /** The harness that wrote the session's transcript; null while there is none. */
    transcript_harness?: string | null;
    /**
     * The sandbox it runs in, as the runner records it (Workbench server only): `own` (asked for
     * its own, not made yet), `project:<item id>`, `shared`, `sandbox:<name>`. Null: not placed
     * yet, or the runner has no sandboxes.
     */
    sandbox?: string | null;
    /** Page version the agent last read. */
    base_page_version: number | null;
    runner_heartbeat_at: string | null;
    /** Whose app last ran (or is running) a turn, and until when it holds the session. */
    run_by?: string | null;
    run_lease_until?: string | null;
    /** Git provider: the session's branch, commits not yet merged, uncommitted files. */
    branch: string | null;
    ahead: number;
    dirty: number;
    merged_at: string | null;
    merged_sha: string | null;
    /** The session's working copy of the page; null until the agent first edits it. */
    page_draft: string | null;
    /** Page version the draft started from (the merge base when publishing). */
    draft_base_version: number | null;
    /** Sections the draft changed since it was last published. */
    draft_changed: string[];
    published_at: string | null;
    /** What the session is doing, in one line (set_status); teammates' agents see it. */
    status_note: string | null;
    /** Files it changes compared with the project branch. */
    status_files: string[];
    status_at: string | null;
    /** Set while its agent waits for another session's answer (ask_session). */
    waiting_on: {
        session: string;
        name: string;
        question: string;
        asked_at: string;
    } | null;
    created_at: string;
    updated_at: string;
};
export type ArtifactVersion = {
    artifact_id: string;
    version: number;
    body_md: string;
    author_id: string | null;
    via_session_id: string | null;
    created_at: string;
};
/** Body of a `page_edit` message: the agent changed one section of its draft. */
export type PageEditBody = {
    section: string;
    why: string;
    before: string | null;
    after: string | null;
};
export type MessageKind = 'text' | 'plan' | 'tool' | 'diff' | 'card' | 'proposed_edit' | 'approval' | 'git' | 'page_edit' | 'decision'
/** A session_notices row from the team, shown in the recipient's conversation. */
 | 'notice';
export type Message = {
    id: string;
    session_id: string;
    author_type: 'user' | 'agent' | 'system';
    author_id: string | null;
    kind: MessageKind;
    body: Record<string, any>;
    delivered: boolean;
    /** Whose app ran the turn this message started, when it wasn't the owner's (failover). */
    ran_by?: string | null;
    created_at: string;
};
export type ProposedEdit = {
    id: string;
    session_id: string;
    artifact_id: string;
    message_id: string | null;
    section: string;
    base_text: string;
    proposed_text: string;
    why: string | null;
    base_version: number;
    status: 'pending' | 'accepted' | 'rejected' | 'stale';
    decided_by: string | null;
    created_at: string;
};
export type TaskStatus = 'backlog' | 'todo' | 'doing' | 'review' | 'done';
/** A ticket in one of an item's task lists: assigned to a person, an agent on the team, or both. */
export type Task = {
    id: string;
    item_id: string;
    /** The task list (an artifact of kind 'tasks') it belongs to. */
    list_id: string;
    /** Its ticket number on the item: T1, T2… */
    number: number;
    /** What to build, why, and "Done when" criteria (markdown). */
    description: string | null;
    /** The agent session that made the last change, for the activity. */
    updated_via_session?: string | null;
    position: number;
    text: string;
    assignee_id: string | null;
    /** An agent on the team that has it: 'lead', or a specialist's name ("Dex"). */
    agent: string | null;
    session_id: string | null;
    status: TaskStatus;
    created_by: string | null;
    created_at: string;
    done_at: string | null;
};
/** One entry in a ticket's activity: a change, an agent's note, a review verdict, a comment. */
export type TaskActivity = {
    id: string;
    task_id: string;
    item_id: string;
    actor_type: 'user' | 'agent' | 'system';
    actor_id: string | null;
    session_id: string | null;
    kind: 'created' | 'status' | 'assign' | 'comment' | 'note' | 'review';
    body: Record<string, any>;
    created_at: string;
};
export type InboxItem = {
    id: string;
    user_id: string;
    item_id: string | null;
    session_id: string | null;
    kind: 'decision' | 'approval' | 'mention' | 'review';
    title: string;
    body: Record<string, any>;
    status: 'open' | 'done';
    created_at: string;
};
export type ItemEvent = {
    id: string;
    item_id: string;
    actor_type: 'user' | 'agent' | 'system';
    actor_id: string | null;
    session_id: string | null;
    kind: string;
    summary: string;
    payload: Record<string, unknown>;
    created_at: string;
};
/** Result of a git loop action, returned to the renderer and stored on `git` messages. */
/** What the project branch has that the default branch doesn't (the Changes view). */
export type BranchChanges = {
    problem: string;
} | {
    branch: string;
    base: string;
    /** False when nothing has merged into the project branch yet. */
    exists: boolean;
    files: {
        path: string;
        added: number;
        removed: number;
        patch: string;
    }[];
    /** Session merges into the project branch, newest first. */
    merges: {
        sha: string;
        title: string;
        at: string;
        files: string[];
    }[];
};
export type GitResult = {
    action: 'merged';
    commits: number;
    files: string[];
    sha: string;
    pushed: boolean;
    pushError?: string;
    into: string;
} | {
    action: 'conflict';
    files: string[];
    into: string;
} | {
    action: 'nothing';
    into: string;
} | {
    action: 'pr';
    url: string;
    number: number;
    existed: boolean;
} | {
    action: 'error';
    message: string;
};
export type PrMeta = {
    number: number;
    state: 'open' | 'draft' | 'merged' | 'closed';
    review: string | null;
    checks: {
        passed: number;
        failed: number;
        pending: number;
    };
    merged_at: string | null;
    checked_at: string;
};
/** A session as a thread in the sessions list (session_threads). */
export type SessionThread = {
    session_id: string;
    last_at: string | null;
    last_author_type: 'user' | 'agent' | 'system' | null;
    last_author_id: string | null;
    last_kind: string | null;
    last_body: Record<string, any> | null;
    /** Messages from anyone but you since you last opened it. */
    unread: number;
    read_at: string | null;
    /** Your open decisions pointing at it. */
    asks: number;
};
/** An agent the organization defines once and calls into review loops. */
export type Specialist = {
    id: string;
    name: string;
    role: string;
    avatar: string;
    color: string;
    model: string;
    instructions: string;
    /** Rounds it may go with another agent before a person has to let it continue. */
    max_rounds: number;
    /** The mark on its square avatar; picked in Settings › Specialists. */
    glyph: 'lead' | 'qa' | 'design' | 'copy' | 'security' | 'helper' | 'sales' | null;
    created_by: string | null;
    created_at: string;
};
/** One review loop between a working session and a specialist. */
export type Review = {
    id: string;
    item_id: string;
    owner_id: string;
    specialist_id: string;
    requester_session: string;
    reviewer_session: string;
    url: string | null;
    focus: string;
    round: number;
    rounds_allowed: number;
    status: 'reviewing' | 'changes' | 'approved' | 'paused' | 'stopped';
    verdict: {
        verdict: string;
        summary: string;
        issues: string[];
        optional: string[];
    } | null;
    thread_id: string | null;
    created_at: string;
    updated_at: string;
};
