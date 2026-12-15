/**
 * `GET /plugins/storage/policy`, and what `PUT` returns.
 */
export type StoragePolicy = {
    /**
     * Bench admins may change plugins' limits on their own benches. Workspace admins always may.
     */
    bench_admins_raise: boolean;
    /**
     * The limits when nobody set one.
     */
    default_row_quota: number;
    default_file_quota: number;
};
