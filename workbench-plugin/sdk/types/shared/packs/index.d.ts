import { type BenchPackPatch } from '../packPatch';
import type { AgentDef, Pack } from './types';
export type { AgentDef, AgentIcon, DocDef, GroupColor, Pack, StageRule } from './types';
export declare const PACKS: Record<string, Pack>;
/** A bench's pack. Unknown ids fall back to Build so an older app still renders. */
export declare function packFor(id: string | null | undefined): Pack;
/**
 * A bench's effective pack: its base pack with its sideloaded plugins' pack patches merged in
 * (`Bench.pack_patches`, shared/packPatch). Use it wherever there's a bench; `packFor(id)` is only
 * the base pack, for choosing a template. The same bench object gives the same pack object, so
 * it's safe as a hook dependency. The runner's `bench_pack` does the same.
 */
export declare function effectivePack(bench: {
    pack: string;
    pack_patches?: readonly BenchPackPatch[] | null;
} | null | undefined): Pack;
/** The agent definition for a session's agent_role. */
export declare function agentFor(pack: Pack, role: string): AgentDef;
/**
 * Whether the pack lists a plugin. This ignores the bench's own switch: prefer `pluginEnabled`
 * (shared/plugins), which the app's remaining callers move to.
 */
export declare const usesProvider: (pack: Pack, provider: string) => boolean;
/**
 * The stage an item moves to when `event` happens, or null to stay put. The rule's `on` and the
 * event may each be a new name or an old one (docs/events.md).
 */
export declare function nextStage(pack: Pack, current: string, event: string): string | null;
/** The page template for a new item. */
export declare const pageBody: (pack: Pack, title: string) => string;
/** What a bench calls its items, in every form the UI needs. */
export type ItemNoun = {
    /** "case" */
    one: string;
    /** "cases" */
    many: string;
    /** "Case" */
    One: string;
    /** "Cases" */
    Many: string;
};
/**
 * A bench's item noun: its own (`item_noun`, `item_noun_plural`) or its pack's. The plural falls
 * back to the singular + "s".
 */
export declare function itemNoun(bench: {
    pack: string;
    pack_patches?: readonly BenchPackPatch[] | null;
    item_noun?: string | null;
    item_noun_plural?: string | null;
}): ItemNoun;
