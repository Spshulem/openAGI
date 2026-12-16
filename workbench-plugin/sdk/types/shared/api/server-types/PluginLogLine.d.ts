/**
 * One log line.
 */
export type PluginLogLine = {
    id: number;
    /**
     * `server` (its server code here) or `runner`.
     */
    source: string;
    /**
     * `debug`, `info`, `warn` or `error`.
     */
    level: string;
    message: string;
    project_id: string | null;
    user_id: string | null;
    created_at: string;
};
