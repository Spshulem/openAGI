import type { Profile } from '../types';
/** People in the workspace (profiles) and workspace-wide settings. */
export interface ProfilesApi {
    /** Everyone in the workspace, by name. */
    list(): Promise<Profile[]>;
    /** When this person's app or runner last checked in (null if never). Throws when not found. */
    runnerHeartbeat(id: string): Promise<string | null>;
    /** Turn a person's "catch up automatically" setting on or off. */
    setAutoCatchUp(id: string, on: boolean): Promise<void>;
    /**
     * A person's own default harness and model for new sessions, over each bench's; a null
     * harness goes back to the bench's.
     */
    setDefaultAgent(id: string, harness: string | null, model: string | null): Promise<void>;
    /** Everyone's id and name (only those columns), unordered. */
    listNames(): Promise<Pick<Profile, 'id' | 'name'>[]>;
    /** A person's name only. Throws when not found. */
    getName(id: string): Promise<Pick<Profile, 'name'>>;
    /** A person's name and GitHub login only. Throws when not found. */
    getNameAndLogin(id: string): Promise<Pick<Profile, 'name' | 'github_login'>>;
    /** Stamp when this person's runner last checked in (null: it stopped). */
    setRunnerHeartbeat(id: string, at: string | null): Promise<void>;
    /** Ids of people whose runner checked in at or after `since` (an ISO time). */
    listOnlineRunnerIds(since: string): Promise<string[]>;
    /** Everyone, every column, in no particular order (`list` sorts by name). */
    listUnordered(): Promise<Profile[]>;
    /** These people, every column (no order). */
    listByIds(ids: string[]): Promise<Profile[]>;
    /**
     * Make someone a workspace admin, or not (workspace admins only). Throws when it would remove
     * the last workspace admin.
     */
    setWorkspaceAdmin(id: string, on: boolean): Promise<void>;
}
