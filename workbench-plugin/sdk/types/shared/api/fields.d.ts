import type { BenchField, FieldConfig, FieldKind, FieldValue, ItemEntry } from '../fields';
/** What `create` needs: a new field on a bench. */
export type NewFieldArgs = {
    name: string;
    kind: FieldKind;
    icon?: string;
    config?: FieldConfig;
    /** Default true. */
    showEmpty?: boolean;
    /** Put it right after this field; left out, last. */
    after?: string;
    /** The key; made from the name when left out. A plugin's field must give it. */
    key?: string;
    /**
     * The plugin that owns it. Then the call is idempotent: when the bench already has the
     * plugin's field with this key, that field comes back instead of a new one.
     */
    pluginId?: string;
};
/** What `update` changes; left out stays. */
export type FieldChangeArgs = {
    name?: string;
    icon?: string;
    config?: FieldConfig;
    showEmpty?: boolean;
    hidden?: boolean;
};
/** What `setValues` returns. */
export type SetFieldsResult = {
    /** The item's stored values afterwards, by field id. */
    fields: Record<string, FieldValue>;
    /** Names of the fields that changed. */
    changed: string[];
};
export type NewEntryArgs = {
    /** The section: a `list` field's id or key. */
    fieldId: string;
    title: string;
    detail?: string | null;
    /** RFC 3339 or YYYY-MM-DD; default now. */
    at?: string;
    personId?: string | null;
};
export type EntryChangeArgs = {
    title?: string;
    detail?: string | null;
    at?: string;
    /** A person (replaces an agent), or null for nobody. */
    personId?: string | null;
    position?: number;
};
/** A bench's fields (properties and list sections), items' values and section entries. */
export interface FieldsApi {
    /** Every field on a bench, hidden ones included, by position. */
    list(benchId: string): Promise<BenchField[]>;
    create(benchId: string, field: NewFieldArgs): Promise<BenchField>;
    update(fieldId: string, change: FieldChangeArgs): Promise<BenchField>;
    /** The bench's new order: every field id, once. */
    reorder(benchId: string, ids: string[]): Promise<BenchField[]>;
    /** Deletes a field and every value and entry in it (bench and workspace admins only). */
    remove(fieldId: string): Promise<void>;
    /** Sets values by field id or key; null clears. Bound fields write the item's owner or type. */
    setValues(itemId: string, values: Record<string, FieldValue | null>, viaSession?: string): Promise<SetFieldsResult>;
    /** Every entry on an item, by section, newest first unless moved. */
    listEntries(itemId: string): Promise<ItemEntry[]>;
    addEntry(itemId: string, entry: NewEntryArgs): Promise<ItemEntry>;
    updateEntry(entryId: string, change: EntryChangeArgs): Promise<ItemEntry>;
    removeEntry(entryId: string): Promise<void>;
}
