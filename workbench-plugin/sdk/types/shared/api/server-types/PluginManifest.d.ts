import type { ManifestAgent } from "./ManifestAgent";
import type { ManifestCollection } from "./ManifestCollection";
import type { ManifestContributes } from "./ManifestContributes";
import type { ManifestEntries } from "./ManifestEntries";
import type { ManifestFields } from "./ManifestFields";
import type { ManifestHarness } from "./ManifestHarness";
import type { ManifestManager } from "./ManifestManager";
import type { ManifestOrchestration } from "./ManifestOrchestration";
import type { ManifestRelease } from "./ManifestRelease";
import type { ManifestRequires } from "./ManifestRequires";
import type { ManifestWorkspace } from "./ManifestWorkspace";
/**
 * `workbench-plugin.json`, checked and normalized: what the server stores and returns.
 */
export type PluginManifest = {
    /**
     * A slug, unique in the workspace, that no built-in uses.
     */
    id: string;
    /**
     * A semantic version (`1.2.0`). A bundle is one id at one version.
     */
    version: string;
    name: string;
    publisher: string;
    description?: string;
    requires: ManifestRequires;
    /**
     * What the plugin may do (docs/plugin-system.md, "Scopes"). Installing grants all of them.
     */
    scopes: Array<string>;
    /**
     * A JSON schema (`"type": "object"`) for the plugin's settings.
     */
    settings?: Record<string, unknown>;
    /**
     * The plugin's own collections, by name (docs/plugin-system.md, "Collections"). Left out
     * when it declares none.
     */
    collections?: {
        [key in string]?: ManifestCollection;
    };
    /**
     * Fields it adds to items (docs/plugin-system.md, "Fields"). Left out when it declares
     * none.
     */
    fields?: ManifestFields;
    /**
     * Tools and instruction lines it gives agents (docs/plugin-system.md, "Agent tools and
     * instructions"). Left out when it declares none.
     */
    agent?: ManifestAgent;
    /**
     * The capabilities it provides (ENG-11511): `manager` or `orchestration`. Left out when
     * none.
     */
    provides?: Array<string>;
    /**
     * The Manager agent's setup, for a plugin that provides `manager`.
     */
    manager?: ManifestManager;
    /**
     * Which agents start on a bench's projects, for a plugin that provides `orchestration`.
     */
    orchestration?: ManifestOrchestration;
    /**
     * The agents sessions can run on, for a plugin that provides `harness` (ENG-11534).
     */
    harness?: ManifestHarness;
    /**
     * The runner driver it does a bench's workspace with, for a plugin that provides
     * `workspace` (ENG-11533).
     */
    workspace?: ManifestWorkspace;
    /**
     * Its `workspace` collection of personas (ENG-11513): agents people can name, like Review
     * team's specialists. Workbench reads them (`GET /personas`) for assigning tickets, naming
     * agents and running reviewers; it never writes them.
     */
    personas?: string;
    entries: ManifestEntries;
    contributes: ManifestContributes;
    release?: ManifestRelease;
};
