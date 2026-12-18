import type { BundleRelease } from "./BundleRelease";
import type { PluginManifest } from "./PluginManifest";
/**
 * An uploaded plugin version (a `plugin_bundles` row).
 */
export type PluginBundle = {
    /**
     * The plugin's id.
     */
    id: string;
    version: string;
    /**
     * Hex SHA-256 of the zip: where its files are served (`/plugins/files/{sha256}/…`).
     */
    sha256: string;
    manifest: PluginManifest;
    /**
     * `zip` (uploaded) or `github` (downloaded from a release).
     */
    source: string;
    /**
     * For `github`: the release it came from.
     */
    release: BundleRelease | null;
    /**
     * The zip's size in bytes.
     */
    size: number;
    /**
     * Who uploaded it; null if they've since been deleted.
     */
    uploaded_by: string | null;
    stored_at: string;
    /**
     * Anyone may install it just for themselves.
     */
    personal_safe: boolean;
    /**
     * Why it fits benches only: the scopes (and `contributes.packPatch`) that change a bench,
     * and `bench` collections (`collections.<name>`).
     */
    bench_only: Array<string>;
    /**
     * Why it needs an install for everyone: `workspace` collections (`collections.<name>`).
     * Personal-safe when this and `bench_only` are both empty.
     */
    everyone_only: Array<string>;
    /**
     * Part of the starter set (`starter.rs`): its hash was pinned by a server release, or it was
     * downloaded from its starter repo. It installs and loads with sideloading off.
     */
    trusted: boolean;
};
