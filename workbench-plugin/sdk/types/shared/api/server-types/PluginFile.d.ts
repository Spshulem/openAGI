import type { CollectionScope } from "./CollectionScope";
/**
 * A file a plugin keeps.
 */
export type PluginFile = {
    id: string;
    plugin_id: string;
    scope: CollectionScope;
    bench_id: string | null;
    user_id: string | null;
    item_id: string | null;
    /**
     * Its name as uploaded.
     */
    name: string;
    content_type: string;
    /**
     * Bytes.
     */
    size: number;
    created_by: string | null;
    created_at: string;
};
