/**
 * One field a plugin declares, normalized.
 */
export type ManifestField = {
    /**
     * The field's kind: one of [`FIELD_KINDS`].
     */
    type: string;
    /**
     * Its name as people see it, 1–40 characters. People may rename it.
     */
    label: string;
    /**
     * The choices of a `select` or `multi_select` field, by label. A choice's id is its label,
     * so a plugin writes `"Won"`, not an id.
     */
    options?: Array<string>;
    /**
     * Made hidden on each bench: the plugin shows the value its own way (an `item.property`),
     * as Initiatives does with the record id it stores. People can show it in the bench's
     * fields.
     */
    hidden?: boolean;
};
