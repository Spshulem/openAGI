/**
 * What one plugin stores in one place, and its limits there.
 */
export type PluginStorage = {
    plugin_id: string;
    /**
     * The bench; null outside benches (`user` rows with no bench, and `workspace` rows).
     */
    bench_id: string | null;
    rows: number;
    /**
     * Bytes of the rows' JSON, key-value entries included.
     */
    bytes: number;
    files: number;
    file_bytes: number;
    /**
     * The limit on `bytes`.
     */
    row_quota: number;
    /**
     * The limit on `file_bytes`.
     */
    file_quota: number;
    /**
     * An admin set `row_quota` (it isn't the default).
     */
    row_quota_set: boolean;
    file_quota_set: boolean;
    /**
     * Outside benches only: the signed-in person's own rows of this plugin, on any bench or
     * none. Zero on a bench's list.
     */
    mine_rows: number;
    mine_bytes: number;
};
