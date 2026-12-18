/**
 * What a plugin is and what it can add to the app (docs/plugin-system.md). Plugins import these
 * through `@workbench/plugin`, never the app's own modules for screens.
 *
 * Imports are relative and type-only, so the registry and its tests run under plain Node.
 */
import type { ComponentType, ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import type { AgentDef, Pack } from '../../../../shared/packs';
import type { FieldDef } from '../../../../shared/fields';
import type { Artifact, Bench, Item, Message, Profile, Session } from '../../../../shared/types';
/** Settings a plugin adds to a new item (git: the repository it builds). */
export type NewItemSettings = {
    repo_url?: string | null;
};
/** Keeps a new session from starting until the plugin is ready on this computer. */
export type StartGate = {
    /** True when the plugin needs the person to do something first. */
    blocked: boolean;
    /** Ask for it; `then` runs once it's done. */
    open: (then: () => void) => void;
    /** The dialog it opens, rendered by the screen. */
    element: ReactNode;
};
/** A line in the session panel's "Reads" or "Writes to" list. */
export type SessionLine = {
    icon: LucideIcon;
    label: string;
};
/** What a project tab or page can see of the project. */
export type ItemView = {
    item: Item;
    artifacts: Artifact[];
    sessions: Session[];
};
/**
 * A tab kind on the project page, at `b/<bench>/<n>/<key>` (git: Changes). The component reads
 * the open project with `useItemContext`.
 */
export type ProjectTab = {
    /** The URL segment, one lower-case word, unique among tabs. */
    key: string;
    label: string;
    icon: LucideIcon;
    Component: ComponentType;
    /** Listed under Pages in the tab bar's "+" menu. */
    inMenu?: boolean;
    /** Whether this project has the tab at all; left out, every project does. */
    available?: (p: ItemView) => boolean;
};
/** A row in the Details panel's Artifacts section that opens one of the plugin's tabs. */
export type ArtifactRow = {
    icon: LucideIcon;
    label: string;
    title?: string;
    /** A small chip on the right naming where it comes from ("GitHub"). */
    chip?: string;
    /** The tab key it opens. */
    tab: string;
};
/** One group a grouping offers: a project is in it when its field's value is `id`. */
export type GroupOption = {
    id: string;
    label: string;
};
/**
 * A way to group the bench sidebar's projects, by one of the plugin's item fields (Initiatives
 * groups by its `initiative` field, naming each group after the initiative). Offered in the
 * sidebar's "Grouped by" menu next to Status.
 */
export type BenchGrouping = {
    /** Unique among groupings, one lower-case word: the sidebar remembers the choice by it. */
    key: string;
    /** Its name in the "Grouped by" menu: "Initiative". */
    label: string;
    /** The item field whose value names a project's group: `<plugin>.<key>`. */
    field: string;
    /** The group for projects with no value, or a value that isn't a group: "No initiative". */
    none: string;
    /**
     * Renders nothing. Calls `onChange` with the groups, in order, when they load and whenever
     * they change. Mounted only while the sidebar groups by this.
     */
    Groups: ComponentType<{
        bench: Bench;
        onChange: (groups: GroupOption[]) => void;
    }>;
};
/** A page of the bench's own, at `b/<bench>/<key>` and in the bench menu (Initiatives). */
export type BenchPage = {
    /** The URL segment, one lower-case word, unique among bench pages; never a number. */
    key: string;
    label: string;
    icon: LucideIcon;
    Component: ComponentType<{
        bench: Bench;
    }>;
};
/**
 * A harness plugin's part in the app (the `harness` capability, docs/plugin-system.md): which
 * harness ids are its, and how the app names them, helps set them up and reads their
 * transcripts. The runner reports what's installed (`runners.harnesses`); this fills in the rest.
 */
export type HarnessEntry = {
    /** Whether a harness id (`sessions.harness`, a runner's report) is one of this plugin's. */
    owns: (harnessId: string) => boolean;
    /** Its harnesses to offer before any runner reports (none online). */
    offline: string[];
    /** A name for one of its harness ids, when no runner has reported a label. */
    label: (harnessId: string) => string;
    /** The icon on its status rows. */
    icon: LucideIcon;
    /** A short note on its rows ("ACP agent"), or none. */
    note?: string;
    /** How to install it and sign in, when the runner doesn't say. */
    setup?: (harnessId: string) => {
        install: string;
        signIn: string;
    } | null;
    /**
     * The harness ids its manifest declares (filled in from `harness` in `workbench-plugin.json`).
     * A harness id goes to the plugin that declares it before one that merely `owns` it (the ACP
     * agents plugin owns every `acp:` id for the runners' own agents).
     */
    declared?: string[];
    /** A row after its harnesses in Settings' list of what a runner can run. */
    statusNote?: (runnerName: string, count: number) => {
        title: string;
        hint: ReactNode;
    };
};
/**
 * What a harness plugin's client code adds to the harnesses its manifest declares (`harness` in
 * `workbench-plugin.json`, ENG-11534): its icon, a note on its rows, and a row after its
 * harnesses in Settings. Everything else comes from the manifest.
 */
export type HarnessUi = Partial<Pick<HarnessEntry, 'icon' | 'note' | 'statusNote'>>;
/**
 * Tickets (the `tickets` capability, docs/plugin-system.md): a bench has them when a plugin
 * provides them there (`Bench.tickets`), and `rpc.tickets` reaches that plugin through the
 * server, whichever it is. These are the shapes it uses.
 */
export type { Ticket, TicketActivity, TicketStatus } from '../../../../shared/types';
export type { NewTicket } from '../../../../shared/api/server-types/NewTicket';
export type { TicketChange } from '../../../../shared/api/server-types/TicketChange';
/** What a section of the project's Details panel gets. */
export type ItemSectionProps = {
    bench: Bench;
    pack: Pack;
    item: Item;
    artifacts: Artifact[];
    sessions: Session[];
    /** Open a tab by its key, with an optional `?search` for it. */
    onOpen: (key: string, search?: string) => void;
};
/** A page of the app's own, at `/p/<key>`, with an entry in the icon rail and phone tab bar. */
export type AppPage = {
    key: string;
    label: string;
    icon: LucideIcon;
    Component: ComponentType;
};
/**
 * How a document of one format shows when it isn't being edited (Slides: `slides`, each "## "
 * section a slide). A document's format is its pack's `docs[].format`, kept in the artifact's
 * `meta.format`. Without a plugin for it, or with that plugin off on the bench, the document shows
 * as plain markdown.
 */
export type PageFormat = {
    /** The `meta.format` it renders. */
    format: string;
    Component: ComponentType<{
        markdown: string;
        artifact: Artifact;
    }>;
};
export type PluginSearchMode = 'quick' | 'deep';
export type PluginSearchHit = {
    id: string;
    kind: string;
    title: string;
    subtitle?: string | null;
    snippet?: string | null;
    path: string;
    badge?: string | null;
    updatedAt?: string | null;
};
export type AppSearchProvider = {
    /** Group heading shown in ⌘K search (e.g. "Supervisor · OpenAGI"). */
    label: string;
    /**
     * Headless component mounted while search is active; fetches results and calls `onResults`
     * whenever results or loading status update.
     */
    /** Additional search provider integrated into ⌘K Quick & Deep search. */
    Component: ComponentType<{
        query: string;
        mode: PluginSearchMode;
        onResults: (state: {
            hits: PluginSearchHit[];
            loading: boolean;
            error?: string | null;
        }) => void;
    }>;
};
/** A row pinned in Home's sidebar right beneath Manager, opening its own screen on Home. */
export type HomeRow = {
    /** Unique URL segment used in `/home?item=plugin:<key>` and `/p/<key>`. */
    key: string;
    label: string;
    subtitle?: string;
    icon: LucideIcon;
    Component: ComponentType;
    Line?: ComponentType;
    Badge?: ComponentType;
};
/**
 * The slots: places in the app that any number of plugins add to, by name. Every slot but
 * `settings.group`, `app.page`, `app.rail`, `app.search`, `home.row` and `harness` belongs to a
 * bench, and only plugins switched on for that bench fill it.
 */
export interface SlotTypes {
    /** A row in the Details panel's Project section, after the bench's fields (git: Repository). */
    'item.property': {
        label: string;
        icon: LucideIcon;
        Component: ComponentType<{
            item: Item;
            sessions: Session[];
        }>;
    };
    /** Tab kinds on the project page. */
    'project.tab': ProjectTab;
    /** A section of the Details panel, after People (Tickets). */
    'item.section': ComponentType<ItemSectionProps>;
    /**
     * Above the composer, in the project's chat and in a session on it, for everyone: live status
     * worth seeing while it lasts (the `jobs` plugin's running background jobs). `session` is set
     * in a session, to show only its own.
     */
    'item.strip': ComponentType<{
        item: Item;
        session?: Session;
    }>;
    /** A section beside the main page, before its Details (Tickets: "Built from this spec"). */
    'page.aside': {
        title: string;
        Component: ComponentType;
    };
    /** A row in Details → Artifacts, or null when this project has nothing to show there. */
    'item.artifactRow': (p: ItemView) => ArtifactRow | null;
    /** Pages of the bench's own, listed in its menu. */
    'bench.page': BenchPage;
    /** Ways to group the bench sidebar's projects, besides Status. */
    'bench.grouping': BenchGrouping;
    /** Pages of the app's own, in the rail. Not tied to a bench. */
    'app.page': AppPage;
    /**
     * An entry at the bottom of the icon rail, above Search (the Agents monitor). Not tied to a
     * bench, and not on the phone. Build it from `railItem`, `RailMark` and `RailLabel`.
     */
    'app.rail': ComponentType;
    /** Additional search provider integrated into ⌘K Quick & Deep search. */
    'app.search': AppSearchProvider;
    /** A row pinned on Home right beneath Manager (e.g. Supervisor). Not tied to a bench. */
    'home.row': HomeRow;
    /** How documents of a format show (Slides). The first plugin on for the bench wins. */
    'page.format': PageFormat;
    /** Rows (dt/dd pairs) in the page's meta list. */
    'item.pageRows': ComponentType<{
        item: Item;
        bench: Bench;
        artifacts: Artifact[];
        basePath: string;
    }>;
    /** The settings a new item starts with (the sidebar's "+" makes it at once). */
    'item.newDefaults': (bench: Bench, items: Item[]) => NewItemSettings;
    /** Extra arguments to create the item with (git: a branch prefix). */
    'item.createArgs': (pack: Pack) => Record<string, unknown>;
    /** For the session owner, above the composer: something to fix before the agent can run. */
    'session.banner': ComponentType<{
        item: Item;
    }>;
    /** In the session header next to Publish. */
    'session.badge': ComponentType<{
        session: Session;
        agent: AgentDef;
    }>;
    /** A section in the session's right panel. */
    'session.panel': ComponentType<{
        session: Session;
        item: Item;
        agent: AgentDef;
    }>;
    /** How the empty session describes where the agent works, or null. */
    'session.intro': (session: Session, agent: AgentDef) => string | null;
    /** Lines for the session panel's "Reads" list. */
    'session.reads': SessionLine[];
    /** Lines for the session panel's "Writes to" list. */
    'session.writes': (agent: AgentDef) => SessionLine[];
    /** Unpublished work the plugin holds for the session ("code: 2 commits"), or null. */
    'session.pending': (session: Session, agent: AgentDef) => string | null;
    /** Publish that work; runs after the page draft is published. */
    'session.publish': (session: Session) => Promise<void>;
    /**
     * A hook, called on every render for every registered plugin that has one, in registration
     * order. `enabled` says whether the plugin is on for this bench; when it isn't, return an
     * unblocked gate.
     */
    'session.startGate': (item: Item | undefined, enabled: boolean) => StartGate;
    /**
     * A group on a Settings page, not tied to a bench (git: the repositories on this computer).
     * Rendered after the page's own groups; build it from `SettingsGroup` and `SettingsRow`.
     */
    'settings.group': {
        page: SettingsPage;
        Component: ComponentType;
    };
    /**
     * A harness plugin's harnesses. An app slot: labels, setup help, status rows and transcript
     * readers apply everywhere (a session keeps its harness when a bench turns it off). The
     * pickers leave out harnesses whose plugin is off for the bench (`harnessAllowed`).
     */
    harness: HarnessEntry;
}
/** Settings pages plugins can add a group to. `machine` shows only in the desktop app. */
export type SettingsPage = 'general' | 'machine';
export type SlotName = keyof SlotTypes;
/** Slots that aren't about one bench: every registered plugin fills them. */
export declare const APP_SLOTS: readonly SlotName[];
/** Renders an artifact's detail view (returns elements; called, not mounted). */
export type ArtifactDetails = (p: {
    artifact: Artifact;
    item: Item;
    people: Map<string, Profile>;
}) => ReactNode;
/**
 * An artifact kind a plugin owns ("git.pr"): its icon and detail view. With `tab`, it opens in
 * one of the plugin's project tabs instead (ticket lists: `tickets?list=<id>`), and has no tab
 * of its own; while the plugin is off on the bench it doesn't open at all.
 */
export type ArtifactKind = {
    icon: LucideIcon;
    Details?: ArtifactDetails;
    tab?: (artifact: Artifact) => string;
};
/** Renders a system message a plugin writes into sessions, by message kind. */
export type MessageRenderer = (p: {
    message: Message;
    owner?: Profile | null;
}) => ReactNode;
/**
 * The surfaces: places one plugin fills at a time. The core's own screen is the default; a
 * plugin that fills a surface replaces it on benches where it's on. Choosing between several
 * comes with install targets (docs/plugin-system.md, "Who a plugin is for").
 */
export interface SurfaceTypes {
    /** Home: the Manager, what needs you, and updates. */
    home: Record<never, never>;
    /**
     * The Manager's screen, on Home. A Manager replacement (the `manager` capability) fills it
     * for the people it's installed for (ENG-11511).
     */
    manager: Record<never, never>;
    /** The project's Chat tab. */
    'project.chat': Record<never, never>;
}
export type SurfaceName = keyof SurfaceTypes;
/** Surfaces that aren't about one bench: any registered plugin can fill them. */
export declare const APP_SURFACES: readonly SurfaceName[];
/** Which plugins a bench has on: its own settings, else its pack's. */
export type PluginScope = {
    bench?: Pick<Bench, 'id' | 'plugins' | 'tickets'> | null;
    pack: Pick<Pack, 'plugins'>;
};
/** A plugin: its identity and what it adds. Built-in plugins are compiled into the app. */
/**
 * A sideloaded plugin's client entry may export this as `migrateSettings`: run once when an
 * install updates to this version, with the version it ran (`fromVersion`, like "1.2.0") and its
 * settings. Returns the settings for this version, which must fit its settings schema.
 * docs/plugin-system.md, "Updates, swaps and removal".
 */
export type MigrateSettings = (fromVersion: string, settings: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>;
/**
 * A sideloaded plugin's client entry may export this as `migrate`: run on update for each row of
 * a collection whose `version` went up, with the collection's `version` the row was written at
 * (`fromVersion`, a number). Returns the row for this version, which must fit its schema.
 */
export type Migrate = (collection: string, fromVersion: number, record: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>;
export type PluginDef = {
    /** Lower case, stable: stored in bench settings and used to prefix its events and kinds. */
    id: string;
    /** Shown on the bench's Plugins page. */
    name: string;
    /** One line on what it adds, for the Plugins page. */
    description: string;
    /** On for every bench unless the bench turns it off. Otherwise on when the pack lists it. */
    onByDefault?: boolean;
    /** One contribution per slot. */
    slots?: {
        [K in SlotName]?: SlotTypes[K];
    };
    /**
     * Artifact kinds it owns. Kept even where the plugin is off, so its existing artifacts still
     * show properly; only its entry points (slots, surfaces) go.
     */
    artifactKinds?: Record<string, ArtifactKind>;
    /** System message kinds it writes, by kind. Kept where it's off, like artifact kinds. */
    messageKinds?: Record<string, MessageRenderer>;
    /** Who to credit for a system event of this kind ("GitHub"), or null. Kept where it's off. */
    eventSource?: (kind: string) => string | null;
    /** Surfaces it fills. */
    surfaces?: {
        [K in SurfaceName]?: ComponentType<SurfaceTypes[K]>;
    };
    /**
     * A harness plugin's look in the app (needs `provides:harness`). Its harnesses are what its
     * manifest declares; the app makes its `harness` slot entry from both.
     */
    harness?: HarnessUi;
    /**
     * Fields it adds to items, like a pack's (docs/bench-fields.md). Made on a bench, by key, once
     * the plugin is on there; hidden everywhere while it's off, values kept.
     */
    fields?: FieldDef[];
};
