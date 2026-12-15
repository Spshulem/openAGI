import type { OfferedVersion } from "./OfferedVersion";
/**
 * `GET /plugins/updates`: one install with newer versions offered.
 */
export type InstallUpdate = {
    install_id: string;
    plugin_id: string;
    /**
     * The version it runs.
     */
    version: string;
    /**
     * The newest version offered.
     */
    latest: string;
    /**
     * Every newer version offered, newest first.
     */
    versions: Array<OfferedVersion>;
};
