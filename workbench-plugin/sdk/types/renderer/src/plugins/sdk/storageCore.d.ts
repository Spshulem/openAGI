/**
 * The storage SDK's calls, bound to one plugin (ENG-11481, docs/plugin-system.md "Plugin data").
 * Pure apart from the API client passed in: no React, so it's tested under Node. `./storage.tsx`
 * adds the hooks.
 *
 * Every call names the plugin it was bound to, so a plugin's code reaches its own collections,
 * key-value entries and files, and the collections other plugins export to it
 * (`collection('<owner>.<name>')`, read-only). The server checks the rest: that the plugin is on
 * for the person there, its scopes, and who may see each row.
 *
 * **Where a call goes.** A collection's scope decides: `workspace` rows are never on a bench;
 * `user` and `bench` rows are on the bench you pass (`benchId`), and in collections linked to
 * items, on the item you pass (`itemId`). Hooks fill both in from where the component is (the
 * bench and project open), unless you pass them; pass `null` for none. Calls outside hooks use
 * only what you pass.
 */
import { FILES_COLLECTION, recordsTable, type CollectionScope, type DataPlace, type FieldFilter, type KvEntry, type PluginFile, type PluginFilesApi, type PluginKvApi, type PluginRecord, type PluginRecordsApi } from '../../../../shared/api/plugins';
import type { ManifestCollection } from '../../../../shared/api/server-types/ManifestCollection';
import type { Migrate } from './types';
export { FILES_COLLECTION, recordsTable };
/** What the storage calls need from the API client: `api.plugins`. */
export type StorageApi = {
    records: PluginRecordsApi;
    kv: PluginKvApi;
    files: PluginFilesApi;
};
/** Where a call goes. Left out: where the component is (hooks) or nowhere (other calls). */
export type StoragePlace = {
    /** A bench; `null` for none (outside benches). */
    benchId?: string | null;
    /** An item, in collections linked to items and for files; `null` for none. */
    itemId?: string | null;
};
/** Where a component is: the bench and project open. */
export type Here = {
    benchId?: string;
    itemId?: string;
};
/** A row, with its data typed. */
export type StoredRecord<T> = Omit<PluginRecord, 'data'> & {
    data: T;
};
/** What a collection query asks for. Filters and `orderBy` take only indexed fields. */
export type CollectionQuery = StoragePlace & {
    where?: Record<string, FieldFilter>;
    /** `created_at` (the default), `updated_at` or an indexed field. */
    orderBy?: string;
    desc?: boolean;
    /** 1–200; 50 when left out. */
    limit?: number;
};
/** One collection: its rows' calls. */
export type Collection<T extends object> = {
    /** The collection's name, as the server knows it. */
    readonly name: string;
    /** The table event its changes arrive as. */
    readonly table: string;
    /** One page of rows; pass `nextCursor` back for the next. */
    query(q?: CollectionQuery & {
        cursor?: string;
    }): Promise<{
        records: StoredRecord<T>[];
        nextCursor: string | null;
    }>;
    /** One row by id; null when there's none you can see. */
    get(id: string): Promise<StoredRecord<T> | null>;
    /** Add a row, checked against the collection's schema. */
    insert(data: T, place?: StoragePlace): Promise<StoredRecord<T>>;
    /**
     * Replace a row's data. With `ifUpdatedAt`, only if nobody changed it since you read it (an
     * ApiError with status 409 otherwise).
     */
    update(id: string, data: T, opts?: {
        ifUpdatedAt?: string;
    }): Promise<StoredRecord<T>>;
    delete(id: string): Promise<void>;
};
/** Whose key-value entry: yours (`user`, the default), the bench's, or everyone's. */
export type KvOptions = {
    scope?: CollectionScope;
    benchId?: string | null;
};
export type KeyValue = {
    /** The value, or undefined when the key isn't set. */
    get<T = unknown>(key: string, opts?: KvOptions): Promise<T | undefined>;
    /** Any JSON, at most 256 KB. */
    set<T = unknown>(key: string, value: T, opts?: KvOptions): Promise<KvEntry>;
    /** Deleting a key that isn't set is fine. */
    delete(key: string, opts?: KvOptions): Promise<void>;
};
/** Whose files: yours (`user`, the default), the bench's, or everyone's; and where. */
export type FileOptions = StoragePlace & {
    scope?: CollectionScope;
};
export type Files = {
    /** Store a file. Its name is `name`, else the File's own name; its type the Blob's. */
    upload(file: Blob, opts?: FileOptions & {
        name?: string;
    }): Promise<PluginFile>;
    /**
     * A link to it that needs no sign-in, for `<img src>` or opening it. Lasts `expiresIn`
     * seconds (an hour by default, a week at most); `download` saves it under its name.
     */
    url(id: string, opts?: {
        expiresIn?: number;
        download?: boolean;
    }): Promise<string>;
    /** One page of files in a place, oldest first; with `itemId`, only that item's. */
    list(opts?: FileOptions & {
        cursor?: string;
        limit?: number;
    }): Promise<{
        files: PluginFile[];
        nextCursor: string | null;
    }>;
    delete(id: string): Promise<void>;
};
/**
 * A collection's definition, as far as placing calls goes, and its `version` (rows written at a
 * lower one are converted as they're read).
 */
type Placing = Pick<ManifestCollection, 'scope' | 'item'> & {
    version?: number;
};
/** A row that couldn't be converted as it was read: left out of what the plugin sees. */
export type UnconvertedRow = {
    id: string;
    collection: string;
    problems: string[];
};
/**
 * Converting rows as they're read (ENG-11496): after an update raises a collection's `version`,
 * rows written at a lower one, such as other people's private `user` rows the update couldn't
 * convert, are converted here with the running version's `migrate`.
 */
export type ReadConversion = {
    /** The running version's `migrate`, once its client entry has loaded. */
    migrate: () => Migrate | undefined;
    /** A row whose `migrate` threw, or whose result doesn't fit the schema. */
    onFailed?: (row: UnconvertedRow) => void;
};
/**
 * The row in its collection's current shape. A row written at a lower `version` goes through
 * `migrate` (kept as it is without one). A `user` row, always the reader's own, is then written
 * back as a conversion: the server checks it against the schema and keeps the old row for
 * rollback. Other rows are converted in memory only: rows the update didn't convert are held back
 * for an older install. Returns null, and reports the row, when `migrate` throws or the server
 * refuses the result; when the write-back fails otherwise (changed meanwhile, held back, offline),
 * the converted row is returned and the next read tries again.
 */
export declare function currentShape(api: StorageApi, pluginId: string, name: string, version: number | undefined, r: PluginRecord, convert: ReadConversion | undefined): Promise<PluginRecord | null>;
/**
 * Where a collection call goes: `given` wins (null meaning none), then `here`. `workspace` rows
 * are never on a bench; an item only goes with collections linked to items.
 */
export declare function placeFor(def: Placing | undefined, given: StoragePlace, here: Here): DataPlace;
/** The storage calls of one plugin, from `here`. */
export type StorageCalls = {
    collection<T extends object = Record<string, unknown>>(name: string, place?: StoragePlace): Collection<T>;
    kv: KeyValue;
    files: Files;
};
/**
 * Binds the storage calls to `pluginId`. `collections` are the ones it declares (by name), so
 * calls go to the right place; `here` is where defaults come from (hooks pass where the
 * component is, other calls nothing).
 */
export declare function storageCalls(api: StorageApi, pluginId: string, collections?: Readonly<Record<string, Placing | undefined>>, here?: Here, convert?: ReadConversion): StorageCalls;
/** A plugin's settings: what its install has, over its settings schema's defaults. */
export declare function withDefaults(schema: Record<string, unknown> | undefined, settings: Record<string, unknown> | undefined): Record<string, unknown>;
