/**
 * One collection an update converts: for the update dialog ("N rows will change").
 */
export type CollectionConversion = {
    collection: string;
    /**
     * Its `version` in the version the install runs; null if it doesn't declare it.
     */
    from: number | null;
    /**
     * Its `version` in the new one.
     */
    to: number;
    /**
     * Rows the update converts now, in the updater's app (with the new version's `migrate`):
     * bench and workspace rows, and the updater's own `user` rows.
     */
    rows: number;
    /**
     * Their size in bytes, as they are.
     */
    bytes: number;
    /**
     * Other people's `user` rows: private, so each converts in its person's app as they use
     * the plugin, not in the updater's.
     */
    lazy_rows: number;
    /**
     * Rows at an older version that stay as they are, because another install of the plugin
     * that reaches them runs a version where the collection is older still.
     */
    held_back: number;
};
