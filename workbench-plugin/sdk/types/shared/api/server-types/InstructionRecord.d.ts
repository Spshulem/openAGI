export type InstructionRecord = {
    collection: string;
    /**
     * A record id, or `{"$field": key}`.
     */
    id: unknown;
};
