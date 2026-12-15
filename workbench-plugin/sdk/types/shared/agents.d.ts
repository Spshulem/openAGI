/** An agent turn running in this app right now (the tab bar's agents popover). */
export type RunningAgent = {
    id: string;
    title: string;
    scope: string;
    status: string;
    note: string | null;
    /** Your own session (else a teammate's, run here because their app is offline). */
    mine: boolean;
    startedAt: string;
    item: {
        ref: string;
        title: string;
        path: string;
    } | null;
};
export type ProcessStats = {
    /** Agent processes (the Claude Code binary) this app started, and still running. */
    agentProcesses: number;
    /** Memory and CPU of this app's main process and everything under it. */
    memoryMb: number;
    cpuPercent: number;
};
