/**
 * One row to convert, as it is now.
 */
export type ConversionRow = {
    id: string;
    /**
     * The collection `version` it was written at: `migrate`'s `fromVersion`.
     */
    schema_version: number;
    data: Record<string, unknown>;
    /**
     * Send it back with the converted row.
     */
    updated_at: string;
};
