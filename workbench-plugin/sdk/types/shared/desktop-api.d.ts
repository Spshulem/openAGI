/**
 * `window.api`: what the desktop app gives the renderer. src/renderer/src/lib/tauri-api.ts
 * provides it over the Tauri commands in desktop/src/lib.rs. Undefined in a plain browser.
 */
import type { ProcessStats, RunningAgent } from './agents';
import type { AuthResponse } from './api/server-types/AuthResponse';
import type { BranchChanges, GitResult } from './types';
import type { CloneProgress } from './repo';
import type { SandboxMethod } from './sandboxes';
import type { UpdateState } from './update';
export type RemoteRunnerInfo = {
    id: string;
    name: string;
    platform: string | null;
    version: string | null;
    started_at: string;
    last_seen: string;
    paused: boolean;
    active: boolean;
};
/**
 * `remote`: the box running your agents now. `box`: your online box, paused or not.
 * `local`: the runner this app launched on this computer, once it's answering (null while a box
 * runs your agents); its id is its row in `runners`. `problem`: why agents can't run here.
 */
export type RunnerWhere = {
    remote: RemoteRunnerInfo | null;
    box: RemoteRunnerInfo | null;
    running: boolean;
    local: {
        id: string;
        name: string;
        version: string;
    } | null;
    problem: string | null;
};
export type LocalConfig = {
    repos: Record<string, string>;
    askBeforeCommands?: boolean;
};
export type LocalServerSession = {
    serverUrl: string;
    isNew: boolean;
    auth: AuthResponse;
};
export type LocalServerStatus = {
    running: boolean;
    serverUrl: string | null;
    initialized: boolean;
    defaultName: string;
};
export type ImportableSession = {
    id: string;
    source: 'claude' | 'codex' | 'paseo' | 'conductor' | 'antigravity' | 'openagi' | string;
    title: string;
    cwd: string | null;
    repoUrl: string | null;
    branch: string | null;
    harness: string | null;
    harnessSessionId: string | null;
    model: string | null;
    resumable: boolean;
    messageCount: number;
    updatedAt: string;
    filePath: string;
    preview: string | null;
};
export type ImportedMessage = {
    role: 'user' | 'assistant' | 'system' | string;
    text: string;
};
export type ImportedSessionContent = {
    resumable: boolean;
    harness: string | null;
    harnessSessionId: string | null;
    model: string | null;
    jsonlLines: string[];
    markdownTranscript: string;
    summary: string;
    messages: ImportedMessage[];
};
export type WorkbenchApi = {
    /** The signed-in person, and the Workbench server (`url`) they're signed in to. */
    runnerAuth: (auth: {
        url: string;
        accessToken: string;
        userId: string;
    } | null) => Promise<{
        running: boolean;
    }>;
    /** Where your agents run: this app, or a remote runner of yours that's online. */
    runnerWhere: () => Promise<RunnerWhere>;
    /** Run your agents on this computer while your runner stays online, or hand them back. */
    setRunnerPaused: (paused: boolean) => Promise<RunnerWhere>;
    onRunnerChanged: (fn: (w: RunnerWhere) => void) => () => void;
    interrupt: (sessionId: string) => Promise<void>;
    /** `sandbox: 'own'`: the specialist's session gets its own sandbox (ENG-11378). */
    assignTask: (taskId: string, agent: string | null, sandbox?: 'own') => Promise<{
        ok: boolean;
        message?: string;
        error?: string;
    }>;
    /** A sandbox runner method (`sandboxes`, `stopSandbox`, `ports`…): its answer, or why not. */
    sandboxCall: (method: SandboxMethod, args: unknown[]) => Promise<{
        ok: true;
        result: unknown;
    } | {
        ok: false;
        error: string;
    }>;
    setBadge: (count: number) => Promise<void>;
    /** The app's self-update: where it stands, check now, restart into a downloaded version. */
    updateState: () => Promise<UpdateState>;
    checkForUpdate: () => Promise<UpdateState>;
    installUpdate: () => Promise<void>;
    onUpdateState: (fn: (s: UpdateState) => void) => () => void;
    setTheme: (theme: 'system' | 'light' | 'dark') => Promise<void>;
    agents: () => Promise<{
        agents: RunningAgent[];
        stats: ProcessStats | null;
    }>;
    stopAll: () => Promise<number>;
    startLead: (itemId: string) => Promise<{
        ok: boolean;
        error?: string;
    }>;
    getConfig: () => Promise<LocalConfig>;
    openAsset: (id: string, title: string) => Promise<boolean>;
    chooseFolder: () => Promise<{
        path: string;
        origin: string | null;
    } | {
        error: string;
    } | null>;
    linkRepo: (path: string, expected: string | null) => Promise<{
        config: LocalConfig;
        error?: string;
    }>;
    cloneRepo: (url: string) => Promise<{
        config: LocalConfig;
        error?: string;
    }>;
    /** How a clone started with `cloneRepo` is going. */
    onCloneProgress: (fn: (p: CloneProgress) => void) => () => void;
    setAskBeforeCommands: (on: boolean) => Promise<LocalConfig>;
    clearRepo: (url: string) => Promise<LocalConfig>;
    mergeSession: (sessionId: string) => Promise<GitResult>;
    branchChanges: (itemId: string) => Promise<BranchChanges>;
    localServerStart: (displayName?: string | null) => Promise<LocalServerSession>;
    localServerStatus: () => Promise<LocalServerStatus>;
    localServerStop: () => Promise<void>;
    importerScan: () => Promise<ImportableSession[]>;
    importerScanSource: (source: string) => Promise<ImportableSession[]>;
    importerReadSession: (source: string, filePath: string, cwd?: string | null, harness?: string | null, harnessSessionId?: string | null) => Promise<ImportedSessionContent>;
};
declare global {
    interface Window {
        /** The desktop app's calls. Undefined in a plain browser. */
        api?: WorkbenchApi;
    }
}
