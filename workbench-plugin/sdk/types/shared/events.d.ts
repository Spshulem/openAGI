/**
 * The official event names (docs/events.md). The counterpart of `runner/blocks/src/events.rs`,
 * which the server and the runner use; `test/events.test.ts` checks that the two match.
 *
 * A name is `<area>.<past tense>` or `<area>.<thing>.<past tense>`. A plugin's events start with
 * its id (`git.*`). Old names still work as aliases: `canonicalEvent` maps them to the new name,
 * so stage rules and the timeline accept both.
 */
export declare const EVENTS: {
    /** An item was created. Payload: `{}`. */
    readonly itemCreated: "item.created";
    /** An item moved to another stage. Payload: `{from, to}`. */
    readonly itemStageChanged: "item.stage_changed";
    /** One request changed an item's field values. Payload: `{fields: [{id, name, from, to}]}`. */
    readonly itemFieldsChanged: "item.fields_changed";
    /** An agent session started on an item. Payload: `{}`. */
    readonly sessionCreated: "session.created";
    /**
     * An item session's turn ended: its status left working or waiting. Not stored; plugins' server
     * code and the bench's orchestration provider hear it. Payload: `{status, agent, title, owner_id,
     * lead, spawned_by, reply}`.
     */
    readonly sessionTurnFinished: "session.turn_finished";
    /** Work on a task started (a session took it, or the lead started builders). Stage rules only. */
    readonly taskStarted: "task.started";
    /** A task was marked done. */
    readonly taskCompleted: "task.completed";
    /** An artifact (asset, link, file…) was added to an item. Payload: `{artifact_id}`. */
    readonly artifactAdded: "artifact.added";
    /** An artifact was saved. Payload: `{artifact_id, version, sections?}`. */
    readonly artifactUpdated: "artifact.updated";
    /** A session's edits were published to a page. Payload: `{artifact_id, version, sections}`. */
    readonly pagePublished: "page.published";
    /** An older version of a page was restored. Payload: `{artifact_id, version, from}`. */
    readonly pageRestored: "page.restored";
    /** git: a session's branch was merged into the item's branch. Payload: `{sha, files}`. */
    readonly gitSessionMerged: "git.session.merged";
    /** git: the item's pull request is open (or a draft). Payload: `{url}`. */
    readonly gitPrOpened: "git.pr.opened";
    /** git: the item's pull request was merged. Payload: `{url}`. */
    readonly gitPrMerged: "git.pr.merged";
    /** git: the item's pull request was closed without merging. Payload: `{url}`. */
    readonly gitPrClosed: "git.pr.closed";
};
export type EventName = (typeof EVENTS)[keyof typeof EVENTS];
/** Old names that still mean an event on the list (old → new). */
export declare const EVENT_ALIASES: {
    readonly 'item.stage': "item.stage_changed";
    readonly 'item.field': "item.fields_changed";
    readonly 'build.started': "task.started";
    readonly 'task.done': "task.completed";
    readonly 'spec.published': "page.published";
    readonly 'spec.restored': "page.restored";
    readonly 'git.merged': "git.session.merged";
    readonly 'session.merged': "git.session.merged";
    readonly 'pr.opened': "git.pr.opened";
    readonly 'git.pr.open': "git.pr.opened";
    readonly 'pr.merged': "git.pr.merged";
    readonly 'pr.closed': "git.pr.closed";
};
export type EventAlias = keyof typeof EVENT_ALIASES;
/** The events something evaluates stage rules on, so a pack's rule may name them. */
export declare const STAGE_RULE_EVENTS: readonly EventName[];
/**
 * The event `name` means: itself when it's on the list, the new name for an old one, null for
 * anything else (a `post`, a typo).
 */
export declare function canonicalEvent(name: string): EventName | null;
/** Whether `kind` (an event's stored kind, maybe an old name) is the event `name`. */
export declare const isEvent: (kind: string, name: EventName) => boolean;
/** Whether two names are the same event (either may be an alias); names off the list match only themselves. */
export declare function sameEvent(a: string, b: string): boolean;
