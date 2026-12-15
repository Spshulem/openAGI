/**
 * Sandboxes as the runner reports them (ENG-11362): each project's agents run in their own
 * sandbox on a runner with sandboxes on. The app reads them live from the runner methods
 * `sandboxes` and `ports(projectId)`; the server keeps only where each session runs
 * (`sessions.sandbox`). Mirrors `SandboxView` in `runner/src/sandboxes.rs` and `PortsView` in
 * `runner/src/ports/mod.rs`.
 */
/** The runner methods the app calls about sandboxes and their ports. */
export declare const SANDBOX_METHODS: readonly ["sandboxes", "startSandbox", "stopSandbox", "resetSandbox", "forkSandbox", "destroySandbox", "sandboxSetupLog", "ports", "openPort", "closePort"];
export type SandboxMethod = (typeof SANDBOX_METHODS)[number];
export type SandboxImage = {
    alias: string;
    fingerprint?: string | null;
    version?: string | null;
    built?: string | null;
    commit?: string | null;
};
/** Resource use; null where the backend can't tell (snake_case, as the runner sends it). */
export type SandboxUsage = {
    memory_bytes: number | null;
    /** CPU time used since start. */
    cpu_nanos: number | null;
    disk_bytes: number | null;
    disk_quota_bytes?: number | null;
    processes: number | null;
};
/** One step of a sandbox's per-project setup. */
export type SandboxSetupStep = {
    name: string;
    status: 'pending' | 'running' | 'ok' | 'failed' | 'skipped';
    exitCode?: number | null;
    seconds?: number | null;
};
/**
 * A sandbox's per-project setup (`.workbench/setup.sh` or devcontainer.json, ENG-11365), as
 * `SetupState` in `runner/src/sandboxes/project_setup.rs`. Absent on runners before it.
 */
export type SandboxSetup = {
    /** `none`: the checkout has no setup file. */
    status: 'none' | 'running' | 'done' | 'failed';
    /** The file it came from, relative to the checkout. */
    source?: string | null;
    startedAt?: string | null;
    finishedAt?: string | null;
    steps?: SandboxSetupStep[];
    /** Why it failed, in a line. */
    error?: string | null;
    /** What of a devcontainer.json wasn't applied, and why. */
    notes?: string[];
    /** Ports it declares, forwarded whenever the sandbox starts. */
    ports?: number[];
    /** The setup file changed since it ran: a reset runs it again. */
    outdated?: boolean;
    /** The output's last lines (the whole of it: `sandboxSetupLog`). */
    tail?: string[];
};
/** The `sandboxSetupLog(target)` runner method's answer. */
export type SandboxSetupLog = {
    setup: SandboxSetup | null;
    log: string;
};
export type SandboxView = {
    /** `project:<item id>`, `manager`, `sandbox:<name>`: what `sessions.sandbox` holds. */
    key: string;
    name: string;
    backend: string;
    project?: string | null;
    /** What people call the project (`BLD-14 Login`). */
    label?: string | null;
    /** The key it was forked from. */
    forkOf?: string | null;
    createdAt: string;
    lastUsedAt?: string | null;
    image: SandboxImage;
    spec: {
        image: string;
        cpus?: number | null;
        memory?: string | null;
        disk?: string | null;
    };
    fresh?: boolean;
    resetAt?: string | null;
    goneSince?: string | null;
    goneReason?: string | null;
    forkSnapshot?: string | null;
    /** Set on an extra sandbox made for a piece of work (ENG-11378). */
    extra?: {
        forSession?: string | null;
        sessions: string[];
        from?: string;
        doneSince?: string | null;
    } | null;
    /** Its project is finished (last stage, or its bench archived): destroyed after the delay. */
    doneSince?: string | null;
    doneReason?: string | null;
    /** Set on a scheduled run's own sandbox, destroyed when the run ends (ENG-11366). */
    run?: {
        session: string;
        schedule?: string | null;
        from?: string;
    } | null;
    /** Made again after the runner destroyed the previous one when the project was finished. */
    recreated?: {
        name: string;
        destroyedAt: string;
        reason: string;
    } | null;
    /** `running`, `stopped`, `missing`, or what the backend says. */
    status: string;
    usage: SandboxUsage;
    /** Sessions using it now on the runner. */
    leases: number;
    /** Processes the runner started in it that still run (background jobs included). */
    processes: number;
    setup?: SandboxSetup | null;
};
/** The `sandboxes` runner method's answer. `backend: 'none'`: this runner has no sandboxes. */
export type SandboxesOverview = {
    backend: string;
    image?: {
        ok: true;
        image: SandboxImage | null;
    } | {
        ok: false;
        error: string;
    };
    sandboxes: SandboxView[];
    orphans: string[];
};
export type PortView = {
    port: number;
    addresses: string[];
    process?: string | null;
    pid?: number | null;
    /** The session whose block it's in (or that opened it); absent: the project's. */
    session?: string | null;
    /** Where to open it, when it's forwarded. */
    url?: string | null;
};
export type ForwardedPort = {
    port: number;
    hostPort: number;
    url: string;
    session?: string | null;
    declared?: boolean;
};
/** The `ports(projectId)` runner method's answer. */
export type PortsView = {
    backend: string;
    sandbox: string;
    running: boolean;
    listening: PortView[];
    forwards: ForwardedPort[];
    sessions: {
        session: string;
        base: number;
        count: number;
    }[];
};
/** What the app shows for a sandbox's state. */
export type SandboxState = 'creating' | 'setting-up' | 'running' | 'stopped' | 'failed' | 'unknown';
export declare const SANDBOX_STATE_LABEL: Record<SandboxState, string>;
/**
 * A sandbox's state: setting up while its setup runs, else what the backend says. A failed
 * setup doesn't make the sandbox failed (it runs, and agents use it): the setup shows its own
 * status.
 */
export declare function sandboxState(s: Pick<SandboxView, 'status' | 'setup'>): SandboxState;
/** A project's sandboxes: its own first, then extra sandboxes and forks, oldest first. */
export declare function projectSandboxes(all: SandboxView[], itemId: string): SandboxView[];
/** What kind of sandbox it is, in a word or two. */
export declare function sandboxKind(s: SandboxView, itemId: string): string;
/**
 * The sessions that run in a sandbox: those the server records there (`sessions.sandbox`),
 * plus those an extra sandbox lists (made for, or joined).
 */
export declare function sessionsIn<T extends {
    id: string;
    sandbox?: string | null;
}>(sb: Pick<SandboxView, 'key' | 'extra'>, sessions: T[]): T[];
/** How a session's `sandbox` column reads in the app; null when it has none. */
export declare function sessionSandboxLabel(sandbox: string | null | undefined, itemId?: string | null): string | null;
/** "1.2 GB", "340 MB"; null when unknown. */
export declare function formatBytes(n: number | null | undefined): string | null;
/**
 * CPU use between two readings of `cpu_nanos`, as a percentage of one CPU (200% is two busy
 * CPUs). Null without two readings, or after a restart (the counter went down).
 */
export declare function cpuPercent(prev: {
    nanos: number;
    at: number;
} | undefined, next: {
    nanos: number | null;
    at: number;
}): number | null;
/**
 * Whether a runner error is the "in use" refusal (`not stopping x: 1 session(s) are using it`,
 * `… process(es) the runner started still run in it`), which forcing overrides.
 */
export declare function isBusyError(message: string): boolean;
/** A row of the ports panel. */
export type PortRow = {
    port: number;
    addresses: string[];
    process?: string | null;
    session?: string | null;
    url?: string | null;
    listening: boolean;
    declared: boolean;
};
/** What listens, plus forwards whose server isn't listening (a declared port), by port. */
export declare function portRows(v: PortsView | undefined): PortRow[];
/** The reason in a runner's "in use" refusal: `not stopping x: 1 session(s) are using it`. */
export declare function busyReason(message: string): string;
