/**
 * The `harness` capability's part of a manifest (ENG-11534; docs/plugin-system.md, "The harness
 * capability"; docs/plugins/authoring.md, "Writing a harness plugin"): the agents a plugin lets
 * sessions run on, each on one of the runner's drivers (`claude`, `codex` or `acp`).
 *
 * The server checks it with the same rules and messages (`check_harness` in
 * `server/src/routes/sideload/harness_manifest.rs`); `test/fixtures/plugin-harness-manifests.json`
 * holds the cases both run. Normalized, each harness's `id` is the full harness id sessions store:
 * `claude`, `codex` or `acp:<id>`.
 */
import type { HarnessCredential } from './api/server-types/HarnessCredential';
import type { HarnessDecl } from './api/server-types/HarnessDecl';
import type { HarnessDriver } from './api/server-types/HarnessDriver';
import type { HarnessOffer } from './api/server-types/HarnessOffer';
import type { ManifestHarness } from './api/server-types/ManifestHarness';
export type { HarnessCredential, HarnessDecl, HarnessDriver, HarnessOffer, ManifestHarness };
export declare const DRIVERS: readonly HarnessDriver[];
export declare const MAX_HARNESSES = 20;
/** Variables a plugin can't set: the runner sets them, or they change how any program runs. */
export declare const RESERVED_ENV: readonly string[];
type Push = (m: string) => void;
/** The driver of a harness id: `claude`, `codex`, or `acp:<id>`; null for any other. */
export declare function driverOf(harnessId: string): HarnessDriver | null;
export declare const validAgentId: (id: string) => boolean;
export declare const validCommand: (c: string) => boolean;
export declare const validEnvName: (n: string) => boolean;
export declare const reservedEnv: (n: string) => boolean;
/** Checks the `harness` part; pushes every problem. */
export declare function checkHarness(v: unknown, push: Push): ManifestHarness | undefined;
/** What the last-harness rule needs to know about an install. */
export type HarnessInstall = {
    id: string;
    target: 'user' | 'bench' | 'all_benches' | 'workspace';
    target_id: string | null;
    mode: string;
    enabled: boolean;
    granted_scopes: string[];
    trusted: boolean;
    /** Its bundle's manifest declares harnesses. */
    harness: boolean;
    /** For an `all_benches` install: the benches that turned it off for themselves (ENG-11551). */
    off_benches?: readonly string[];
};
/**
 * The benches a harness plugin is on for, as the bench's admins see it (`harness_benches` in
 * server/src/routes/harnesses.rs): an enabled install of a harness plugin with `provides:harness`
 * granted, trusted unless sideloading is on, on the bench, on all benches (unless the bench
 * turned it off), or for everyone as Default or Required.
 */
export declare function harnessBenches(installs: readonly HarnessInstall[], benches: readonly string[], sideloading: boolean): Set<string>;
/**
 * The benches turning off or uninstalling `installId` would leave without a harness: they have
 * one now and wouldn't after. With `onBench`, turning it off on that bench only (an all-benches
 * install, ENG-11551). The server refuses that (`keep_a_harness`); the app says so first.
 */
export declare function benchesLeftWithoutHarness(installs: readonly HarnessInstall[], benches: readonly string[], sideloading: boolean, installId: string, onBench?: string): string[];
/**
 * Why an install stays on: it's the last harness on these benches (their names). The same words
 * as the server's (`last_harness_message`).
 */
export declare function lastHarnessMessage(name: string, benches: readonly string[]): string;
