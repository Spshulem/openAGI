import type { PluginRecord } from "./PluginRecord";
/**
 * A page of rows.
 */
export type RecordPage = {
    records: Array<PluginRecord>;
    /**
     * Pass it back as `cursor` for the next page; null on the last one.
     */
    next_cursor: string | null;
};
