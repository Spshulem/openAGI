import type { HarnessStatus } from './server-types/HarnessStatus';
export type { HarnessStatus };
/** A remote runner (a `workbench-runner` on another machine) as the app shows it. */
export type RunnerInfo = {
    id: string;
    name: string;
    platform: string | null;
    version: string | null;
    started_at: string;
    last_seen: string;
    /** Paused from the app: online, but your Mac runs the agents. */
    paused: boolean;
    /** Whether it is running agents right now (stays true until a pause takes effect). */
    active: boolean;
    /** The harnesses it can run, as it last reported them. */
    harnesses: HarnessStatus[];
};
/** A call the app sent a runner, as the runner picks it up. */
export type RunnerRequest = {
    id: string;
    method: string;
    args: unknown[];
    created_at: string;
};
/** Where a call stands, as the app polls it. */
export type RunnerRequestState = {
    status: 'pending' | 'running' | 'done' | 'error';
    result: unknown;
    error: string | null;
};
/** Remote runners and the calls the app sends them (runner_requests). */
export interface RunnersApi {
    /**
     * A person's runners that checked in after `since`, most recently seen first: what each can
     * run (`harnesses`), for the app's harness picker.
     */
    listOnline(userId: string, since: string): Promise<RunnerInfo[]>;
    /** A person's most recently seen runner that checked in after `since`; null when none. */
    latestOnline(userId: string, since: string): Promise<RunnerInfo | null>;
    /** Pause a runner from the app, or let it run agents again. */
    setPaused(id: string, paused: boolean): Promise<void>;
    /** Say whether a runner is running agents now. */
    setActive(id: string, active: boolean): Promise<void>;
    /** A person's runners with this name (only the paused column). */
    listPausedByName(userId: string, name: string): Promise<{
        paused: boolean;
    }[]>;
    /** Remove a person's runners with this name. */
    removeByName(userId: string, name: string): Promise<void>;
    /** Register a runner, with the harnesses it can run (none when left out); returns its id. */
    register(row: {
        user_id: string;
    } & Pick<RunnerInfo, 'name' | 'platform' | 'version' | 'paused' | 'active'> & Partial<Pick<RunnerInfo, 'harnesses'>>): Promise<string>;
    /**
     * Stamp a runner's last_seen, and its harnesses when given (left out, they stay as they
     * were); returns whether it's paused, null when the row is gone.
     */
    checkIn(id: string, at: string, harnesses?: HarnessStatus[]): Promise<{
        paused: boolean;
    } | null>;
    remove(id: string): Promise<void>;
    /**
     * Send a runner call (a runner_requests row); returns its id. With `runnerId`, only that
     * runner may answer it.
     */
    sendRequest(userId: string, method: string, args: unknown[], runnerId?: string): Promise<string>;
    /** Where a call stands. Throws when it's gone. */
    getRequest(id: string): Promise<RunnerRequestState>;
    deleteRequest(id: string): Promise<void>;
    /** Delete a call only if no runner has picked it up yet. */
    cancelPendingRequest(id: string): Promise<void>;
    /** Post how a call is going (`result: { progress }`), only while it's running. */
    postProgress(id: string, progress: unknown): Promise<void>;
    /** Claim a pending call for this runner; false when another got it first. */
    claimRequest(id: string, runnerId: string): Promise<boolean>;
    /** Answer a call (status done, its result). */
    finishRequest(id: string, result: unknown): Promise<void>;
    /** Fail a call (status error, with the message). */
    failRequest(id: string, message: string): Promise<void>;
    /** A person's pending calls, oldest first, at most `limit`. */
    listPendingRequests(userId: string, limit: number): Promise<RunnerRequest[]>;
}
