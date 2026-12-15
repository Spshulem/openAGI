/**
 * One converted row.
 */
export type ConvertedRow = {
    id: string;
    data: Record<string, unknown>;
    /**
     * The `updated_at` the row had when it was read.
     */
    updated_at: string;
};
