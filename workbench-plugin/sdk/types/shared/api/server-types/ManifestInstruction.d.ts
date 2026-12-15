import type { InstructionRecord } from "./InstructionRecord";
/**
 * One instruction line, normalized.
 */
export type ManifestInstruction = {
    /**
     * One line, with `{{record.<path>}}` and `{{field.<key>}}` placeholders.
     */
    text: string;
    /**
     * The record `{{record.…}}` reads.
     */
    record?: InstructionRecord;
};
