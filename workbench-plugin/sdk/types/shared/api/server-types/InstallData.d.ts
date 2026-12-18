/**
 * `GET /plugins/installs/{id}/data`: what uninstalling it with its data would delete, and what
 * stays because other installs of the plugin reach it.
 */
export type InstallData = {
    install_id: string;
    plugin_id: string;
    /**
     * What would be deleted.
     */
    rows: number;
    bytes: number;
    files: number;
    file_bytes: number;
    /**
     * What would stay, for other installs.
     */
    kept_rows: number;
    kept_bytes: number;
    /**
     * How many benches keep some of the plugin's data for other installs.
     */
    kept_benches: number;
    /**
     * Data outside benches stays for other installs.
     */
    kept_outside_benches: boolean;
};
