import type { InstallMode } from "./InstallMode";
import type { InstallTarget } from "./InstallTarget";
/**
 * The body of a plugin suggestion's inbox entry (`kind: "approval"`).
 */
export type PluginRequestBody = {
    /**
     * Always `plugin_install`.
     */
    request: string;
    /**
     * The same on every admin's copy.
     */
    request_id: string;
    plugin_id: string;
    version: string;
    /**
     * The plugin's name and publisher, from its manifest.
     */
    name: string;
    publisher: string;
    target: InstallTarget;
    target_id?: string;
    /**
     * The bench's name, for `bench`.
     */
    bench_name?: string;
    /**
     * The mode suggested.
     */
    mode: InstallMode;
    /**
     * The note; empty when there's none.
     */
    note: string;
    /**
     * Every scope the plugin asks for: approving grants them all.
     */
    scopes: Array<string>;
    settings: Record<string, unknown>;
    /**
     * Who asked: their name, and id.
     */
    asked_by: string;
    asked_by_id: string;
    /**
     * Once answered: `Approve` or `Decline`, who did, and the install approving made.
     */
    choice?: string;
    decided_by?: string;
    install_id?: string;
};
