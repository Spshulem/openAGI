import type { EventAlias, EventName } from '../events';
import type { FieldDef } from '../fields';
export type AgentIcon = 'sparkles' | 'code' | 'bot' | 'search' | 'compass';
export type AgentDef = {
    /** Stored on sessions.agent_role. */
    id: string;
    name: string;
    /** One line shown when starting a session. */
    blurb: string;
    icon: AgentIcon;
    /**
     * What the agent may do in its workspace. 'code': edit files and run commands.
     * 'read': read files and the web; it changes only the page draft. 'review': a specialist
     * reviewing another session's workspace: read and run, no edits.
     */
    tools: 'code' | 'read' | 'review';
    /** The agent's role, appended to the shared Workbench instructions. */
    prompt: string;
    /** Kept so older sessions still render; not offered for new ones. */
    retired?: boolean;
};
export type DocDef = {
    title: string;
    /** Markdown; {{title}} becomes the item title. */
    template: string;
    /** What the document is for; given to agents working on it. */
    brief?: string;
    /**
     * Title of another document whose first draft this one builds on: its drafting session starts
     * once that document's drafting turn finishes, instead of right away.
     */
    after?: string;
    /** 'slides' shows each "## " section as a slide. */
    format?: 'doc' | 'slides';
};
/** A choice's color (a bench field's options). */
export type GroupColor = 'gray' | 'blue' | 'violet' | 'amber' | 'green' | 'red';
/**
 * Move an item to `to` when the event `on` happens (e.g. "git.pr.merged"), if it's in `from`.
 * `on` is a name from docs/events.md; an old name (an alias) still matches.
 */
export type StageRule = {
    on: EventName | EventAlias;
    to: string;
    from?: string[];
};
export type Pack = {
    id: string;
    name: string;
    nouns: {
        /** "Project", "Initiative", "Ticket"… */
        item: string;
        /** The main page's short name, lower case: "spec", "brief". */
        page: string;
    };
    itemTypes: string[];
    stages: string[];
    /**
     * The fields a new bench from this pack starts with, in order: properties (Details panel)
     * and list sections (Overview). Benches change them in settings; see docs/bench-fields.md.
     */
    fields: FieldDef[];
    /** The stage the "In review" view shows; omit for no such view. */
    reviewStage?: string;
    page: {
        /** Title of the main page artifact. */
        title: string;
        /** Markdown with "## " sections; {{title}} becomes the item title. */
        template: string;
        /**
         * Store the main page as blocks with stable ids: sections have owners, and agents claim,
         * comment on and report outcomes against blocks.
         */
        blocks?: boolean;
    };
    /**
     * More documents each new item gets besides the main page (a market analysis, a deck…).
     * With a brief, an agent session starts drafting the document as soon as the item exists.
     */
    docs?: DocDef[];
    /**
     * Built-in plugins a bench from this pack uses unless it switches them off, by id ("git").
     * Whether one is on for a bench: `pluginEnabled` (shared/plugins).
     */
    plugins: string[];
    /** Git settings when the pack uses the git provider. */
    git?: {
        branchPrefix: string;
    };
    agents: AgentDef[];
    /**
     * Reviews the team expects before work is done: which specialist reviews what. Agents are told
     * the rule, and reminded once at the end of a turn that changed work without asking.
     */
    reviews?: {
        specialist: string;
        when: string;
    }[];
    defaultAgent: string;
    /**
     * Who works on every new item: a lead agent (started with the item; it opens the channel with
     * its questions and owns the outcome) and the specialists who join for reviews.
     */
    team?: {
        lead: string;
        leadName: string;
        specialists: string[];
    };
    /**
     * What the lead does first on a new item, instead of opening the channel with questions:
     * {{title}} is the item's title. A schedule filing an item starts it with this right away.
     */
    leadBrief?: string;
    stageRules: StageRule[];
    /**
     * What the bench opens on: your own items ('mine', the default) or everyone's ('all', for
     * shared queues like support). People's last choice per bench wins.
     */
    defaultScope?: 'mine' | 'all';
    /** Under "New {item}" in the create dialog. */
    newItemBlurb: string;
};
