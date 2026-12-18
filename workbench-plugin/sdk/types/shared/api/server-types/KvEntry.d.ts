import type { CollectionScope } from "./CollectionScope";
/**
 * A key-value entry (the `_kv` collection).
 */
export type KvEntry = {
    plugin_id: string;
    key: string;
    scope: CollectionScope;
    bench_id: string | null;
    /**
     * Any JSON.
     */
    value: unknown;
    updated_by: string | null;
    updated_at: string;
};
