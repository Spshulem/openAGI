import type { ServerCodeState } from "./ServerCodeState";
/**
 * The server part's state, for the plugin's page.
 */
export type ServerCodeStatus = {
    install_id: string;
    state: ServerCodeState;
    /**
     * Why it isn't running, in words, when it's `stopped`.
     */
    reason: string | null;
    /**
     * How many times it crashed and was restarted since the server started.
     */
    restarts: number;
    last_error: string | null;
    started_at: string | null;
    crashed_at: string | null;
    /**
     * When it restarts, while `crashed`.
     */
    next_restart_at: string | null;
    /**
     * What it registered.
     */
    events: Array<string>;
    schedules: Array<string>;
    timers: Array<string>;
    tools: Array<string>;
    webhook: boolean;
    /**
     * It adds to agents' turns (`wb.turn`, ENG-11513).
     */
    turn: boolean;
    /**
     * The decision cards whose answers it handles (`wb.decision`).
     */
    decisions: Array<string>;
    /**
     * The capabilities it serves (`wb.provide`, ENG-11531).
     */
    provides: Array<string>;
};
