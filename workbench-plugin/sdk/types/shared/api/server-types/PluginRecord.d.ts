import type { CollectionScope } from "./CollectionScope";
/**
 * One row of a plugin's collection.
 */
export type PluginRecord = {
    id: string;
    /**
     * The plugin whose collection it's in.
     */
    plugin_id: string;
    collection: string;
    scope: CollectionScope;
    /**
     * Its bench: for `bench` rows, rows linked to an item, and `user` rows kept on a bench.
     */
    bench_id: string | null;
    /**
     * Its person, for `user` rows.
     */
    user_id: string | null;
    /**
     * Its item, in collections linked to items.
     */
    item_id: string | null;
    /**
     * The row: a JSON object that fits the collection's schema.
     */
    data: Record<string, unknown>;
    /**
     * The collection's `version` when it was last written.
     */
    schema_version: number;
    created_by: string | null;
    created_at: string;
    updated_by: string | null;
    updated_at: string;
};
