/**
 * Pack patches and the effective pack (ENG-11474, docs/plugin-system.md, "Install, configure,
 * update"). A sideloaded plugin with the `bench.pack` scope may ship a pack patch
 * (`contributes.packPatch`): a JSON object that adds to the bench's pack. A bench's **effective
 * pack** (`effectivePack` in ./packs) is its base pack (`packFor`) with the patches that apply to
 * it merged in, in the order the server lists them (`Bench.pack_patches`, lowest precedence
 * first).
 *
 * The runner merges the same way (`apply_pack_patch` in `runner/src/packs.rs`); both run the
 * cases in `test/fixtures/pack-patches.json`, so the two can't drift.
 *
 * A patch can only add to a pack and set a few of its values, never remove: items already in a
 * stage must keep it. What it may change:
 *
 * ```json
 * {
 *   "nouns": { "item": "Case", "page": "brief" },
 *   "itemTypes": { "add": ["Incident"] },
 *   "stages": { "add": ["QA", { "name": "Triage", "before": "Backlog" }, { "name": "Ship", "after": "QA" }] },
 *   "reviewStage": "QA",
 *   "defaultScope": "all",
 *   "page": { "title": "Brief", "template": "## Problem\n…" },
 *   "docs": { "add": [{ "title": "Runbook", "template": "# {{title}} runbook", "brief": "…" }] },
 *   "stageRules": { "add": [{ "on": "git.pr.opened", "to": "QA", "from": ["Build"] }] }
 * }
 * ```
 *
 * - Names (nouns, item types, stages, titles) are non-empty strings of at most 80 characters.
 * - `stages.add`: a new stage goes right after `after`, else right before `before`, else last.
 *   A stage the pack already has is left where it is.
 * - `reviewStage` and a rule's `to` must be a stage of the merged pack.
 * - `docs.add`: a document with the same title as one the pack has replaces it.
 * - `stageRules.add`: new rules go first, so they're checked before the pack's own.
 * - Anything else is skipped: an invalid part never breaks the pack. `checkPackPatch` lists
 *   what was skipped, for the Plugins page.
 */
import type { Pack } from './packs/types';
import type { PackPatch as BenchPackPatch } from './api/server-types/PackPatch';
export type { BenchPackPatch };
/** The keys a pack patch may have. */
export declare const PACK_PATCH_KEYS: readonly ["nouns", "itemTypes", "stages", "reviewStage", "defaultScope", "page", "docs", "stageRules"];
/** `pack` with one patch merged in. Never changes `pack`; invalid parts are skipped. */
export declare function applyPackPatch(pack: Pack, patch: unknown): Pack;
/**
 * What in a patch would be skipped, in plain words, for the Plugins page. Empty when every part
 * applies to `pack` (or, without one, when the patch is well formed).
 */
export declare function checkPackPatch(patch: unknown, pack?: Pack): string[];
/** `pack` with every patch merged in, in order. */
export declare function applyPackPatches(pack: Pack, patches: readonly {
    patch: unknown;
}[]): Pack;
