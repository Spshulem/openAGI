import type { CollectionEdit } from "./CollectionEdit";
import type { CollectionScope } from "./CollectionScope";
/**
 * One collection a plugin declares, normalized: every field is filled in.
 */
export type ManifestCollection = {
    /**
     * The shape's version, 1 when left out. Rows record the version that wrote them, for
     * migrations on update (later).
     */
    version: number;
    /**
     * A JSON schema file in the zip, with `"type": "object"`. Every write is checked against it.
     */
    schema: string;
    /**
     * Field paths to index (`due`, `owner.id`): the only fields queries can filter on.
     */
    indexes: Array<string>;
    scope: CollectionScope;
    /**
     * Rows are linked to an item: each has one, is deleted with it, and is seen only by people
     * who can see the item.
     */
    item: boolean;
    /**
     * Other plugins may read it, with `data.plugin:<id>.<collection>.read`.
     */
    export: boolean;
    /**
     * Who may change and delete its rows: `members` (left out) or `creator`.
     */
    edit?: CollectionEdit;
};
