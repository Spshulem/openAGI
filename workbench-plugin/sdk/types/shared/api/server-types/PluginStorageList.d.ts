import type { PluginStorage } from "./PluginStorage";
/**
 * `GET /plugins/storage`: the plugins that store something in one place, or have limits set
 * there. A plugin that isn't listed stores nothing and has the default limits.
 */
export type PluginStorageList = {
    /**
     * The bench; null outside benches.
     */
    bench_id: string | null;
    plugins: Array<PluginStorage>;
    default_row_quota: number;
    default_file_quota: number;
    /**
     * Whether the signed-in person may change limits here.
     */
    can_change_limits: boolean;
};
