import type { BundleDetail } from './server-types/BundleDetail';
import type { InstallMode } from './server-types/InstallMode';
import type { InstallTarget } from './server-types/InstallTarget';
import type { InstallTargets } from './server-types/InstallTargets';
import type { PluginBundle } from './server-types/PluginBundle';
import type { PluginInstall } from './server-types/PluginInstall';
import type { PluginManifest } from './server-types/PluginManifest';
import type { UploadedBundle } from './server-types/UploadedBundle';
import type { PluginRequestBody } from './server-types/PluginRequestBody';
import type { PluginRequestSent } from './server-types/PluginRequestSent';
import type { CollectionScope } from './server-types/CollectionScope';
import type { FieldFilter } from './server-types/FieldFilter';
import type { KvEntry } from './server-types/KvEntry';
import type { PluginRecord } from './server-types/PluginRecord';
import type { RecordPage } from './server-types/RecordPage';
import type { PluginFile } from './server-types/PluginFile';
import type { InstallData } from './server-types/InstallData';
import type { PluginStorage } from './server-types/PluginStorage';
import type { PluginStorageList } from './server-types/PluginStorageList';
import type { StoragePolicy } from './server-types/StoragePolicy';
import type { BundleRelease } from './server-types/BundleRelease';
import type { InstallUpdate } from './server-types/InstallUpdate';
import type { OfferedVersion } from './server-types/OfferedVersion';
import type { PluginSource } from './server-types/PluginSource';
import type { SourceRelease } from './server-types/SourceRelease';
import type { SourceTagStyle } from './server-types/SourceTagStyle';
import type { UpdatePreview } from './server-types/UpdatePreview';
import type { UpdateReason } from './server-types/UpdateReason';
import type { CollectionConversion } from './server-types/CollectionConversion';
import type { ConversionPage } from './server-types/ConversionPage';
import type { ConversionRow } from './server-types/ConversionRow';
import type { ConvertedResult } from './server-types/ConvertedResult';
import type { ConvertedRow } from './server-types/ConvertedRow';
import type { UpdateConversion } from './server-types/UpdateConversion';
import type { RollbackPreview } from './server-types/RollbackPreview';
import type { PluginRuntimeInfo } from './server-types/PluginRuntimeInfo';
import type { PluginLogLine } from './server-types/PluginLogLine';
import type { ServerCodeStatus } from './server-types/ServerCodeStatus';
import type { ServerCodeState } from './server-types/ServerCodeState';
import type { PluginRunnerStatus } from './server-types/PluginRunnerStatus';
import type { ManagerProvider } from './server-types/ManagerProvider';
import type { MyManager } from './server-types/MyManager';
export type { ManagerProvider, MyManager, PluginRuntimeInfo, PluginLogLine, ServerCodeStatus, ServerCodeState, PluginRunnerStatus, RollbackPreview, CollectionConversion, ConversionPage, ConversionRow, ConvertedResult, ConvertedRow, UpdateConversion, BundleDetail, BundleRelease, InstallUpdate, OfferedVersion, PluginSource, SourceRelease, SourceTagStyle, UpdatePreview, UpdateReason, CollectionScope, InstallData, PluginStorage, PluginStorageList, StoragePolicy, FieldFilter, KvEntry, PluginFile, PluginRecord, RecordPage, InstallMode, InstallTarget, InstallTargets, PluginBundle, PluginInstall, PluginManifest, PluginRequestBody, PluginRequestSent, UploadedBundle };
/** What `updateInstall` needs. */
export type UpdateInstallArgs = {
    /** A version newer than the install's. */
    version: string;
    /** Every scope the new version lists, including any it adds: updating approves all of them. */
    grantedScopes: string[];
    /** Left out: the install's settings stay as they are. */
    settings?: Record<string, unknown>;
    /**
     * The conversion holding the converted rows (`startConversion`), when the update converts any
     * (`UpdatePreview.conversions`). `runUpdate` in the app fills this in.
     */
    conversion?: string;
};
/** What `install` needs. */
export type NewInstallArgs = {
    pluginId: string;
    version: string;
    target: InstallTarget;
    /** The bench for `bench`; left out for the others (`user` is always you). */
    targetId?: string;
    /** Left out: the target's default (`INSTALL_MODES` in shared/pluginManifest). */
    mode?: InstallMode;
    /** Left out: on. */
    enabled?: boolean;
    /** Every scope the manifest lists: installing approves all of them. */
    grantedScopes: string[];
    settings?: Record<string, unknown>;
};
/** What `changeInstall` changes; left out stays. */
export type InstallChangeArgs = {
    /** Move it (Share…, or narrowing), with `targetId` as for `install`. */
    target?: InstallTarget;
    targetId?: string;
    /** Moving without a mode keeps it if the new target takes it, else the default. */
    mode?: InstallMode;
    enabled?: boolean;
    /** Replaces the settings. */
    settings?: Record<string, unknown>;
};
/** A base URL for a bundle's files that needs no token. */
export type BundleBase = {
    /** Ends in `/`: `import(base + manifest.entries.client)`. Relative imports resolve under it. */
    url: string;
    /** When it stops working (unix seconds). */
    expiresAt: number;
};
/**
 * Where a plugin's data call runs: on a bench (`benchId`), on an item (`itemId`, which implies its
 * bench), or outside benches (neither). The plugin must be on for you there.
 */
export type DataPlace = {
    benchId?: string;
    itemId?: string;
};
/** What `records.query` asks for. Filters and `orderBy` take only fields the collection indexes. */
export type RecordQueryArgs = DataPlace & {
    /** By field path; ANDed. */
    where?: Record<string, FieldFilter>;
    /** `created_at` (the default), `updated_at` or an indexed field; then the row's id. */
    orderBy?: string;
    desc?: boolean;
    /** 1–200; 50 when left out. */
    limit?: number;
    /** `nextCursor` from the previous page, with the same filters and order. */
    cursor?: string;
};
/**
 * A plugin's own collections (ENG-11480, docs/plugin-system.md "Collections"). `pluginId` is the
 * plugin making the call; `collection` is one it declares, or `<owner>.<collection>` for another
 * plugin's exported one (read-only, with the `data.plugin:<owner>.<collection>.read` scope).
 *
 * Errors are ApiErrors: 400 for a bad call or data that doesn't fit the collection's schema
 * (`detail.problems` lists why), 403 when the plugin isn't on for you there or lacks a scope,
 * 404 for rows, benches and items you can't see. Changes arrive as table events named
 * `recordsTable(pluginId, collection)`.
 */
export interface PluginRecordsApi {
    /** One page of rows; `nextCursor` is null on the last page. */
    query(pluginId: string, collection: string, args?: RecordQueryArgs): Promise<{
        records: PluginRecord[];
        nextCursor: string | null;
    }>;
    /** One row; null when there's none you can see. */
    get(pluginId: string, collection: string, id: string): Promise<PluginRecord | null>;
    /**
     * Add a row. `bench` collections need a bench; collections linked to items need `itemId`;
     * `workspace` ones take neither.
     */
    create(pluginId: string, collection: string, data: Record<string, unknown>, place?: DataPlace): Promise<PluginRecord>;
    /**
     * Replace a row's data. With `ifUpdatedAt`, only if nobody changed it since (409 otherwise).
     * `conversion`: writing back a `user` row the plugin's `migrate` converted as it was read,
     * after an update (no write rate; the old row is kept for rollback).
     */
    replace(pluginId: string, collection: string, id: string, data: Record<string, unknown>, opts?: {
        ifUpdatedAt?: string;
        conversion?: boolean;
    }): Promise<PluginRecord>;
    delete(pluginId: string, collection: string, id: string): Promise<void>;
}
/** Which key-value entries: yours (`user`), a bench's (`bench`, needs `benchId`), or everyone's. */
export type KvPlaceArgs = {
    scope: CollectionScope;
    benchId?: string;
};
/** A plugin's key-value entries (the `_kv` collection). Values are any JSON, at most 256 KB. */
export interface PluginKvApi {
    /** The entry, or null when the key isn't set. */
    get(pluginId: string, key: string, place: KvPlaceArgs): Promise<KvEntry | null>;
    set(pluginId: string, key: string, value: unknown, place: KvPlaceArgs): Promise<KvEntry>;
    /** Deleting a key that isn't set is fine. */
    delete(pluginId: string, key: string, place: KvPlaceArgs): Promise<void>;
}
/** The table event a collection's changes arrive as (`_kv` for key-value entries). */
export declare function recordsTable(pluginId: string, collection: string): string;
/** The pseudo-collection plugin files' changes arrive as: `recordsTable(pluginId, FILES)`. */
export declare const FILES_COLLECTION = "_files";
/** Whose files: yours (`user`), a bench's (`bench`), or everyone's, and where. */
export type FilePlaceArgs = DataPlace & {
    scope: CollectionScope;
};
/**
 * A plugin's files (ENG-11481), in the file store's `plugins` bucket. The same rules as records:
 * the plugin must be on for you where the file is and have the `storage` scope; `user` files are
 * yours, `bench` ones the bench's, `workspace` ones everyone's; a file linked to an item is seen
 * only by people who can read the item. Changes arrive as `recordsTable(pluginId, '_files')`.
 */
export interface PluginFilesApi {
    /** Upload one (at most the server's `files.max_upload_mb`). Uploads never overwrite. */
    upload(pluginId: string, body: Blob | ArrayBuffer | Uint8Array, place: FilePlaceArgs & {
        name?: string;
        contentType?: string;
    }): Promise<PluginFile>;
    /** One page of files in a place, oldest first; `itemId` lists only that item's. */
    list(pluginId: string, place: FilePlaceArgs & {
        cursor?: string;
        limit?: number;
    }): Promise<{
        files: PluginFile[];
        nextCursor: string | null;
    }>;
    /** One file's details; null when there's none you can see. */
    get(pluginId: string, id: string): Promise<PluginFile | null>;
    /**
     * A link to the file's bytes that needs no token: for `<img src>` or opening it. Lasts
     * `expiresIn` seconds (default an hour, at most a week). `download` saves it under its name.
     */
    url(pluginId: string, id: string, opts?: {
        expiresIn?: number;
        download?: boolean;
    }): Promise<string>;
    delete(pluginId: string, id: string): Promise<void>;
}
/**
 * Plugins: a bench's switches for built-in plugins (ENG-11456), and sideloaded plugins
 * (ENG-11473, docs/plugin-system.md "Sideloaded plugins"): zips uploaded as bundles, and
 * installs of a bundle for a person, benches or everyone.
 *
 * Built-in switches are stored only when a bench overrides its pack; they also ride on
 * `Bench.plugins`. Bundles and installs change live: watch the `plugin_bundles` and
 * `plugin_installs` tables with `realtime.onTableChanges` and refetch.
 */
export interface PluginsApi {
    /** Switch a built-in plugin on or off for a bench; `settings` left out keeps what it had. */
    set(benchId: string, pluginId: string, change: {
        enabled: boolean;
        settings?: Record<string, unknown>;
    }): Promise<void>;
    /** Drop the bench's own switch, so the pack decides again. */
    reset(benchId: string, pluginId: string): Promise<void>;
    /** Whether this server allows sideloaded plugins (`unsafe_allow_sideloaded_plugins`). */
    sideloading(): Promise<boolean>;
    /**
     * Upload a plugin zip. A zip that fails the checks throws an ApiError (400) whose
     * `detail.problems` lists every problem; another zip already stored as the same id and
     * version, 409; sideloading off, 403.
     */
    uploadBundle(zip: Blob | ArrayBuffer | Uint8Array): Promise<UploadedBundle>;
    /** Every uploaded bundle, newest first. */
    bundles(): Promise<PluginBundle[]>;
    /** One bundle and where you may install it; null when there's no such bundle. */
    bundle(pluginId: string, version: string): Promise<BundleDetail | null>;
    /**
     * A base URL for a bundle's files that needs no token (default: for a day; at most a week).
     * Use it to load the client entry.
     */
    bundleBase(pluginId: string, version: string, expiresIn?: number): Promise<BundleBase>;
    /** One file of a bundle, by its hash and path (with the sign-in token). */
    bundleFile(sha256: string, path: string): Promise<ArrayBuffer>;
    /** The installs you can see: yours, your benches', and those for all benches or everyone. */
    installs(): Promise<PluginInstall[]>;
    /**
     * Install a bundle. Throws 403 when you may not install on that target, 400 when it isn't
     * personal-safe and the target is `user` (`detail.bench_only` says why) or a scope is missing
     * (`detail.missing`), or the settings don't fit the manifest's settings schema
     * (`detail.fields` has the problem per field, `detail.problems` all of them), and 409 when
     * it's already installed there (`detail.install_id`).
     */
    install(args: NewInstallArgs): Promise<PluginInstall>;
    /**
     * Change an install: move it, change its mode (within its target's modes), turn it on or off,
     * or replace its settings (checked as for `install`). People's own choices for an install for
     * everyone outlive a change of mode; Required ignores them.
     */
    changeInstall(installId: string, change: InstallChangeArgs): Promise<PluginInstall>;
    /**
     * Uninstall. Its data stays unless `deleteData`: then the rows and files this install reaches
     * and no other install of the plugin does are deleted too (`storage.installData` says what).
     */
    uninstall(installId: string, opts?: {
        deleteData?: boolean;
    }): Promise<void>;
    /**
     * Where an install's runner code (ENG-11510) runs now (`GET /plugins/installs/{id}/runner-status`): one
     * row per project, runner and person, with whether it's in a sandbox (`sandbox: 'none'` is
     * unsandboxed, on the runner's machine) and its state.
     */
    runnerStatus(installId: string): Promise<PluginRunnerStatus[]>;
    /** Your current Manager provider (`GET /me/manager`): plugin replacing Manager, or null. */
    myManager(): Promise<MyManager>;
    /**
     * Your own choice for an install for everyone (`PUT /plugins/installs/{id}/mine`): `true`
     * turns an Available one on for you, `false` turns a Default one off, `null` clears your
     * choice (Available is then off for you, Default on). Returns the install with `mine` set.
     * Throws 400 for a Required install switched off or an install on another target, 404 when
     * you can't see it, and 403 for `true` while sideloading is off.
     */
    setMine(installId: string, enabled: boolean | null): Promise<PluginInstall>;
    /**
     * Turn an all-benches install off on one bench, or back on (`PUT
     * /plugins/installs/{id}/benches/{bench_id}`, ENG-11551): it stops reaching that bench, for
     * everyone there; other benches keep it. Its own switch (`changeInstall`) stays the workspace
     * admins'. Returns the install with `off_benches` updated. Throws 400 for an install on another
     * target, a Required one switched off, or the bench's last harness; 403 unless you're the
     * bench's admin or a workspace admin (or for `true` while sideloading is off); 404 when you
     * can't see the bench.
     */
    setBenchInstall(installId: string, benchId: string, enabled: boolean): Promise<PluginInstall>;
    /**
     * Suggest to admins: ask the admins who can install on a target to do it. Each gets an
     * `approval` inbox entry whose body is a `PluginRequestBody`. Throws 400 when you could
     * install there yourself (or the target is `user`), 404 for a bench you can't see, and 409
     * when it's installed there already, you asked already (`detail.request_id`), or there's no
     * admin to ask.
     */
    suggest(args: SuggestArgs): Promise<PluginRequestSent>;
    /** Approve a suggestion from your inbox: installs it, as you. Closes every admin's copy. */
    approveRequest(inboxId: string, mode?: InstallMode): Promise<PluginInstall>;
    /** Decline a suggestion from your inbox. Closes every admin's copy. */
    declineRequest(inboxId: string): Promise<void>;
    /**
     * GitHub repos plugins come from (ENG-11494, docs/plugin-system.md "Plugins from GitHub").
     * Watch the `plugin_sources` table and refetch. Each has its newest release (`latest`), when it
     * was last checked, and why that failed (`check_error`).
     */
    sources(): Promise<PluginSource[]>;
    /**
     * Add a source (workspace admins): `owner/repo` or a GitHub URL, and the plugin id for a repo
     * with several plugins (tags `<id>/v<version>`). Left out, the repo must tag `v<version>`.
     * Throws 403 when the server's `plugin_sources` doesn't allow the repo (or sideloading is off),
     * 400 when it has no matching release, 409 when the plugin has a source already
     * (`detail.source_id`), and 502 when GitHub can't be read.
     */
    addSource(args: {
        repo: string;
        pluginId?: string;
    }): Promise<PluginSource>;
    /** Remove a source (workspace admins). What was downloaded from it stays installed. */
    removeSource(sourceId: string): Promise<void>;
    /** Check every source for new releases now. Failures are in each source's `check_error`. */
    checkSources(): Promise<PluginSource[]>;
    /** Check one source now. */
    checkSource(sourceId: string): Promise<PluginSource>;
    /**
     * Download a release (the newest, or `version`) as a bundle, ready to `install`. Its zip goes
     * through the upload checks (400, `detail.problems`), its manifest must match the tag (400),
     * and a version stored with other bytes is refused (409). 403 when the repo isn't allowed any
     * more, 404 for no such release, 502 when GitHub fails.
     */
    downloadRelease(sourceId: string, version?: string): Promise<UploadedBundle>;
    /**
     * The newer versions offered for the installs you can see (only those with any): the newest
     * release on the plugin's source, newer stored zips, and versions other installs run. Nothing
     * is applied until someone updates.
     */
    updates(): Promise<InstallUpdate[]>;
    /**
     * What updating an install to a version changes, for the update dialog: both bundles, the
     * scopes it adds, its breaking-change warning and release notes. Downloads the version if it
     * isn't stored yet. Needs the right to change the install.
     */
    previewUpdate(installId: string, version: string): Promise<UpdatePreview>;
    /**
     * Update an install to a newer version. Throws 400 when it isn't newer, a scope isn't approved
     * (`detail.missing`) or the settings don't fit; 404 when the version can't be found.
     */
    updateInstall(installId: string, args: UpdateInstallArgs): Promise<PluginInstall>;
    /**
     * Roll an install back to `previous_version`, with the settings and scopes it had before.
     * Throws 400 when there's nothing to roll back to.
     */
    rollbackInstall(installId: string): Promise<PluginInstall>;
    /** What rolling back restores: the version, and the converted rows that go back. */
    rollbackPreview(installId: string): Promise<RollbackPreview>;
    /**
     * Converting an install's rows for an update (ENG-11496, docs/plugin-system.md "Updates,
     * swaps and removal"). Use `runUpdate` from the app's sideload module rather than these: it
     * runs the new version's `migrate` and `migrateSettings`. Start a conversion for the version;
     * it replaces any the install had, and expires an hour after its last batch.
     */
    startConversion(installId: string, version: string): Promise<UpdateConversion>;
    /** A page of a collection's rows still to convert (by id; `after` is the last page's `next`). */
    conversionRows(conversionId: string, collection: string, page?: {
        after?: string;
        limit?: number;
    }): Promise<ConversionPage>;
    /**
     * Send back converted rows of one collection (at most 500). Each must fit the new version's
     * schema, or the batch is refused with 400 (`detail.rows`: `[{id, problems}]`).
     */
    sendConverted(conversionId: string, collection: string, rows: ConvertedRow[]): Promise<ConvertedResult>;
    /** Give up a conversion. Nothing it staged was applied. */
    abandonConversion(conversionId: string): Promise<void>;
    /** Plugins' own collections. */
    records: PluginRecordsApi;
    /** Plugins' key-value entries. */
    kv: PluginKvApi;
    /** Plugins' files. */
    files: PluginFilesApi;
    /** What plugins store, and their limits (ENG-11482). */
    storage: PluginStorageApi;
    /** Plugins' server code: its state, logs and secrets (ENG-11509). */
    runtime: PluginRuntimeApi;
}
/**
 * An install's server code (docs/plugins/authoring.md, "Server code"), for the install's admins:
 * the people who may change it. Each throws 403 for others and 404 when you can't see it.
 */
export interface PluginRuntimeApi {
    /** Its state, recent log lines (newest first, `limit` 1–500, 100 by default), webhook URL and secret names. */
    info(installId: string, limit?: number): Promise<PluginRuntimeInfo>;
    /** Stop its server code and start it again. */
    restart(installId: string): Promise<void>;
    /** Set a secret its code reads with `wb.secrets.get(name)`. Needs the `server.secrets` scope. */
    setSecret(installId: string, name: string, value: string): Promise<void>;
    deleteSecret(installId: string, name: string): Promise<void>;
}
/**
 * What plugins store and their limits (docs/plugin-system.md, "Limits"). Each plugin has a row
 * quota (50 MB) and a file quota (1 GB) on each bench, and one more outside benches, for `user`
 * rows with no bench and `workspace` rows. A write past a quota fails with 413, and one past the
 * write rate with 429.
 */
export interface PluginStorageApi {
    /**
     * What each plugin stores on a bench, or outside benches (`benchId` left out, with your own
     * share in `mine_rows`). Plugins that store nothing there and have the default limits aren't
     * listed. 404 for a bench you can't see.
     */
    list(where?: {
        benchId?: string;
    }): Promise<PluginStorageList>;
    /**
     * Set a plugin's limits on a bench or outside benches, in bytes; null is the default. 403
     * unless you're a workspace admin, or the bench's admin while the workspace lets bench admins.
     */
    setLimits(args: {
        pluginId: string;
        benchId?: string;
        rowQuota: number | null;
        fileQuota: number | null;
    }): Promise<PluginStorage>;
    /** The default limits, and whether bench admins may change them on their benches. */
    policy(): Promise<StoragePolicy>;
    /** Let bench admins change plugins' limits on their benches, or not. Workspace admins only. */
    setPolicy(benchAdminsRaise: boolean): Promise<StoragePolicy>;
    /** What uninstalling an install with its data would delete, and what stays for others. */
    installData(installId: string): Promise<InstallData>;
}
/** What `suggest` needs. */
export type SuggestArgs = {
    pluginId: string;
    version: string;
    /** `bench`, `all_benches` or `workspace`. */
    target: Exclude<InstallTarget, 'user'>;
    /** The bench, for `bench`. */
    targetId?: string;
    /** The mode to suggest; left out, the target's default. */
    mode?: InstallMode;
    note?: string;
    /** Starting settings: yours, when sharing your own install. */
    settings?: Record<string, unknown>;
};
/** Whether an inbox entry's body is a plugin suggestion. */
export declare function isPluginRequest(body: unknown): body is PluginRequestBody;
