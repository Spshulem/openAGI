/**
 * Where an install's runner part runs, for its page.
 */
export type PluginRunnerStatus = {
    install_id: string;
    project_id: string;
    /**
     * `BLD-3 Website`.
     */
    project: string;
    user_id: string;
    runner: string;
    sandbox: string;
    state: string;
    detail: string | null;
    updated_at: string;
};
