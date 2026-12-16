import type { PluginLogLine } from "./PluginLogLine";
import type { ServerCodeStatus } from "./ServerCodeStatus";
/**
 * `GET /plugin-runtime/installs/{id}`.
 */
export type PluginRuntimeInfo = {
    install_id: string;
    /**
     * The bundle has server code (`entries.server`).
     */
    has_server: boolean;
    /**
     * Its server code's state; null when it has none.
     */
    server: ServerCodeStatus | null;
    /**
     * Where webhooks go, with `server.webhooks`. Treat it as a secret.
     */
    webhook_url: string | null;
    /**
     * The names of the secrets set for it (never their values).
     */
    secrets: Array<string>;
    /**
     * Recent log lines, newest first.
     */
    logs: Array<PluginLogLine>;
};
