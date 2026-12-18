export type Profile = {
    id: string;
    name: string;
    initials: string;
    github_login: string | null;
    avatar_url: string | null;
    created_at: string;
    auto_catch_up: boolean;
    runner_heartbeat_at: string | null;
    /**
     * Your own default harness for new sessions, over each bench's; null to use the bench's.
     */
    default_harness: string | null;
    /**
     * The model that goes with it; null for the harness's default.
     */
    default_model: string | null;
    /**
     * A workspace admin: changes workspace settings and manages any bench. Separate from bench
     * roles.
     */
    workspace_admin: boolean;
};
