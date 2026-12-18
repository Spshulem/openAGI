/**
 * Sideloaded plugins in the app (ENG-11474): which installs apply to you (./reach), loading each
 * plugin version's themes and client code, checking scopes (./scopes), registering it in the
 * same registry the built-ins use, and the state of every install for the Plugins page.
 *
 * A plain store with no React and no network: what it fetches comes in through `SideloadDeps`,
 * so it's tested under Node. `./react.tsx` drives it from the app.
 *
 * - **Loaded**: registered (its client part, if any) and its themes on offer.
 * - **Refused**: it needs a newer Workbench, or contributes something it has no scope for.
 * - **Failed**: its bundle couldn't be read, its code threw while loading, or it threw later
 *   while the app used it. It stays off until the app restarts.
 * - **Off**: the install doesn't apply to you (switched off, Available and not chosen, …), or
 *   sideloading is off on the server. Trusted installs (the starter set, `install.trusted`)
 *   load whatever the switch says.
 */
import type { PluginInstall } from '../../../../shared/api/server-types/PluginInstall';
import type { PluginManifest } from '../../../../shared/api/server-types/PluginManifest';
import { type PluginReach } from '../registry';
import type { PluginDef } from '../sdk/types';
import { type PluginTheme } from './themes';
/** What loading needs from outside: the server and the module loader. */
export type SideloadDeps = {
    /** A bundle's manifest; null when there's no such bundle. */
    manifest: (pluginId: string, version: string) => Promise<PluginManifest | null>;
    /** A file out of a bundle, as text. */
    text: (sha256: string, path: string) => Promise<string>;
    /**
     * Loads a client entry's source (`./loader`). `plugin` says whose, so its `@workbench/plugin`
     * can be bound to it (storage calls reach its own data).
     */
    loadModule: (source: string, plugin: {
        pluginId: string;
        manifest: PluginManifest;
    }) => Promise<PluginDef>;
    /** The running app's version, for `requires.workbench`. */
    appVersion: string;
    /** Where errors go besides the Plugins page. */
    log?: (message: string, error: unknown) => void;
};
export type LoadState = 'loading' | 'loaded' | 'refused' | 'failed' | 'off';
/** One install as the Plugins page shows it. */
export type SideloadedPlugin = {
    install: PluginInstall;
    pluginId: string;
    version: string;
    /** The manifest's name once it's known; the id until then. */
    name: string;
    state: LoadState;
    /** Why it's refused, failed or off. */
    reasons: string[];
    /** What was skipped while loading (theme tokens it can't set), for a loaded one. */
    notes: string[];
    /** Where it applies, when it's loaded. */
    reach: PluginReach | null;
    /** The themes it offers, when it's loaded. */
    themes: PluginTheme[];
};
/** A theme on offer, with how its plugin ranks. */
export type OfferedTheme = PluginTheme & {
    rank: number;
    required: boolean;
};
export declare class SideloadStore {
    private deps;
    private loads;
    /** Versions that threw: off until the app restarts. */
    private failed;
    private installs;
    private allowed;
    private plans;
    private offReasons;
    private listeners;
    private snapshot;
    private synced;
    private themeSnapshot;
    constructor(deps: SideloadDeps);
    /** Every install you can see, and its state. The same array until something changes. */
    list: () => readonly SideloadedPlugin[];
    /**
     * Still finding out which plugins apply (before the first `sync`), or loading one. A link to
     * a sideloaded plugin's page or tab waits for this, rather than treating it as unknown.
     */
    pending: () => boolean;
    /** The themes on offer, best-ranked plugin first. */
    themes: () => readonly OfferedTheme[];
    /**
     * The install of a loaded plugin that applies on `benchId` (null: off benches), best first:
     * its settings are the ones the plugin's code sees there. Null when none applies. The same
     * object until the installs change.
     */
    installFor: (pluginId: string, benchId: string | null) => PluginInstall | null;
    subscribe: (listener: () => void) => (() => void);
    /**
     * The installs you can see changed (or who you are, or whether the server allows sideloading):
     * load what now applies, unload what doesn't, and update where the rest reach. With
     * sideloading off, only trusted installs (the starter set) apply.
     */
    sync(installs: readonly PluginInstall[], me: string, allowed?: boolean): void;
    /** Every load started so far has finished. For tests. */
    settled(): Promise<void>;
    private load;
    /** A loaded plugin threw: off for this session. */
    private fail;
    /** Registers what's loaded, updates where it reaches, and rebuilds the snapshots. */
    private apply;
    private rebuild;
    /** Unregisters everything. For tests, and signing out. */
    reset(): void;
}
