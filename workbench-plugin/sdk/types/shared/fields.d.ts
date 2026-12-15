import type { GroupColor } from './packs/types';
/** Every kind a field can be. `list` is a section of entries; the rest hold one value. */
export declare const FIELD_KINDS: readonly ["text", "number", "date", "person", "select", "multi_select", "url", "list"];
export type FieldKind = (typeof FIELD_KINDS)[number];
/** The kinds a property (a single-value field) can be. */
export declare const PROPERTY_KINDS: Exclude<FieldKind, "list">[];
export declare const FIELD_KIND_LABELS: Record<FieldKind, string>;
/** The icons a field can have (lucide names; the renderer maps them in lib/fieldIcons). */
export declare const FIELD_ICONS: readonly ["circle-dot", "user", "users", "calendar", "clock", "hash", "dollar", "tag", "tags", "link", "text", "building", "flag", "milestone", "scale", "list", "star", "alert", "mail", "target"];
export type FieldIcon = (typeof FIELD_ICONS)[number];
/** One choice of a `select` or `multi_select` field. Values store the id, so labels can change. */
export type FieldOption = {
    id: string;
    label: string;
    color?: GroupColor;
};
/** Per-kind settings. */
export type FieldConfig = {
    /** `select`, `multi_select`. */
    options?: FieldOption[];
    /** `number`: plain, or money in `currency` (ISO code, default USD). */
    format?: 'plain' | 'currency';
    currency?: string;
};
/**
 * A field whose value lives in an existing item column instead of a stored value: `owner` is
 * `items.owner_id` (Build's Lead), `type` is `items.type` (option labels are the type names).
 */
export type FieldBinding = 'owner' | 'type';
/** A bench's field definition (`bench_fields`). */
export type BenchField = {
    id: string;
    bench_id: string;
    /** Slug, unique on the bench, fixed once made. */
    key: string;
    name: string;
    kind: FieldKind;
    icon: string;
    config: FieldConfig;
    position: number;
    /** Shown with no value (Details), or with no entries (Overview). */
    show_empty: boolean;
    /** Hidden everywhere; values are kept. */
    hidden: boolean;
    binding: FieldBinding | null;
    /** The plugin that owns it ("git"), or null for the bench's own field. */
    plugin_id: string | null;
    created_at: string;
    updated_at: string;
};
/**
 * A stored value, by kind: text/url a string, number a number, date `YYYY-MM-DD`, person a
 * profile id, select an option id, multi_select option ids.
 */
export type FieldValue = string | number | string[];
/** An entry of a list section (`item_entries`). */
export type ItemEntry = {
    id: string;
    item_id: string;
    field_id: string;
    position: number;
    /** When it happened (RFC 3339). */
    at: string;
    title: string;
    detail: string | null;
    /** A person, or an agent: its session and the name shown. */
    person_id: string | null;
    session_id: string | null;
    who_label: string | null;
    created_by: string | null;
    created_at: string;
    updated_at: string;
};
/**
 * A pack's default field, in order: benches made from the pack start with these. Plugins
 * declare their fields the same way (`definePlugin({ fields })`).
 */
export type FieldDef = {
    key: string;
    name: string;
    kind: FieldKind;
    icon: FieldIcon;
    config?: FieldConfig;
    /** Default true. */
    showEmpty?: boolean;
    binding?: FieldBinding;
};
export declare const MAX_FIELDS_PER_BENCH = 50;
export declare const MAX_TEXT_VALUE = 2000;
export declare const MAX_ENTRY_TITLE = 200;
export declare const MAX_ENTRY_DETAIL = 500;
/** A field's key from its name: lower case, `_` between words, at most 40 characters. */
export declare function fieldKey(name: string): string;
/** Option ids from labels, for pack defaults. */
export declare const options: (labels: string[], colors?: GroupColor[]) => FieldOption[];
export declare const isList: (f: Pick<BenchField, "kind">) => boolean;
/** The minimum of an item a field value reads. */
type ValueSource = {
    owner_id: string;
    type: string;
    fields?: Record<string, FieldValue> | null;
};
/** An item's value for a field: bound fields read their column; null when empty. */
export declare function fieldValue(item: ValueSource, field: BenchField): FieldValue | null;
export declare function isEmptyValue(v: unknown): boolean;
/** Why a value can't go in a field, or null when it can. The server checks the same rules. */
export declare function checkFieldValue(field: BenchField, v: unknown): string | null;
/** A value as a person reads it. `personName` names profile ids. */
export declare function formatFieldValue(field: BenchField, v: FieldValue | null, personName?: (id: string) => string): string;
/** Properties (not sections), in order; hidden ones left out unless asked. */
export declare const propertiesOf: (fields: BenchField[], withHidden?: boolean) => BenchField[];
/** List sections, in order; hidden ones left out unless asked. */
export declare const sectionsOf: (fields: BenchField[], withHidden?: boolean) => BenchField[];
/**
 * The fields a bench uses now: its own, and those of plugins that are on for it. A plugin's
 * fields stay in the table while it's off (values kept) but show nowhere.
 */
export declare const fieldsInUse: (fields: BenchField[], pluginOn: (pluginId: string) => boolean) => BenchField[];
/** A plugin's declared fields the bench doesn't have yet, matched by key. */
export declare const missingFields: (fields: Pick<BenchField, "key">[], defs: FieldDef[]) => FieldDef[];
export {};
