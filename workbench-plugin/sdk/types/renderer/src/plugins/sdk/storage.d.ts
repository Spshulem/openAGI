import type { KvEntry, PluginFile } from '../../../../shared/api/plugins';
import type { ManifestCollection } from '../../../../shared/api/server-types/ManifestCollection';
import { type Collection, type CollectionQuery, type FileOptions, type Here, type KvOptions, type ReadConversion, type StorageCalls, type StoredRecord } from './storageCore';
export type { Collection, CollectionQuery, FileOptions, Files, Here, KeyValue, KvOptions, StoragePlace, StoredRecord } from './storageCore';
/** A live collection query: its rows, and the collection's calls. */
export type LiveCollection<T extends object> = Collection<T> & {
    records: StoredRecord<T>[];
    /** More rows after these: pass it to `query({ cursor })`. */
    nextCursor: string | null;
    isLoading: boolean;
    error: Error | null;
};
/** A live key-value entry. */
export type LiveKv<T> = {
    /** Undefined while loading and when the key isn't set. */
    value: T | undefined;
    isLoading: boolean;
    error: Error | null;
    set(value: T): Promise<KvEntry>;
    remove(): Promise<void>;
};
/** A live list of files in one place. */
export type LiveFiles = {
    files: PluginFile[];
    nextCursor: string | null;
    isLoading: boolean;
    error: Error | null;
};
/** Everything storage, for one plugin. */
export type PluginStorage = StorageCalls & {
    /**
     * A collection's rows where the component is, kept up to date: anyone's change to it
     * refetches. `query` filters and sorts on indexed fields, and may name a bench or item.
     */
    useCollection<T extends object = Record<string, unknown>>(name: string, query?: CollectionQuery): LiveCollection<T>;
    /** A key-value entry where the component is (yours on this bench, by default), kept up to date. */
    useKv<T = unknown>(key: string, opts?: KvOptions): LiveKv<T>;
    /** The files in a place (yours on this bench, by default), kept up to date. */
    useFiles(opts?: FileOptions & {
        limit?: number;
    }): LiveFiles;
    /**
     * The plugin's settings where the component is: its install's (sideloaded) or the bench's
     * (built-in), over the settings schema's defaults.
     */
    useSettings<T extends Record<string, unknown> = Record<string, unknown>>(): T;
    /** Where the component is: the bench and project open, which storage calls default to. */
    usePlace(): Here;
};
/** What binding needs to know about a plugin. */
export type StorageBinding = {
    pluginId: string;
    /** The collections it declares, by name: their scopes place calls. */
    collections?: Readonly<Record<string, ManifestCollection | undefined>>;
    /** A hook: its settings where the component is (`here`), defaults filled in. */
    useSettings: (here: Here) => Record<string, unknown>;
    /** Converting rows written at an older collection `version` as they're read (ENG-11496). */
    convert?: ReadConversion;
};
/** Where the component is: the bench and project in the URL (`/b/<bench>/<number>/…`). */
export declare function usePlace(): Here;
/** The storage calls and hooks of one plugin. */
export declare function bindStorage(b: StorageBinding): PluginStorage;
/**
 * A built-in plugin's storage: `const { useCollection, kv } = pluginStorage('schedules')`.
 * Built-ins keep data on benches only, and declare their collections in the server's
 * `plugin_data/builtin.rs`.
 */
export declare function pluginStorage(pluginId: string): PluginStorage;
/** The shared module's storage: each call says how to get one bound to a plugin. */
export declare const unboundStorage: Omit<PluginStorage, 'usePlace'>;
