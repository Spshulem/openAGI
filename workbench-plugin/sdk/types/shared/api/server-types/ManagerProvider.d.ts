import type { ManifestManager } from "./ManifestManager";
/**
 * The plugin that is a person's Manager.
 */
export type ManagerProvider = {
    plugin_id: string;
    plugin_name: string;
    /**
     * The install it comes from (the best ranked at the version that runs).
     */
    install_id: string;
    version: string;
    /**
     * Its agent setup; `None` keeps the built-in Manager's agent.
     */
    manager?: ManifestManager;
};
