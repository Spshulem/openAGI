import type { HarnessStatus } from '../../../shared/api/runners';
import { type ManifestHarness } from '../../../shared/pluginHarness';
import type { TranscriptReader } from '../../../shared/transcript/types';
import { type SlotEntry } from './registry';
import type { HarnessEntry, PluginScope } from './sdk/types';
/**
 * The harness of sessions, benches and transcripts that don't name one: the server's default
 * (`DEFAULT_HARNESS` in server/src/harness.rs), which was the only harness before there were
 * others. A stored value, not a choice the app makes.
 */
export declare const DEFAULT_HARNESS = "claude";
/**
 * A harness plugin's entry: what its manifest declares, with what its client code adds. The
 * plugin with `runner_agents` also owns the `acp:` ids of the runners' own agents.
 */
export declare function harnessEntryOf(m: ManifestHarness, client?: Partial<HarnessEntry>): HarnessEntry;
/**
 * The plugin that has a harness id, with its entry: the one declaring it, else one that owns it
 * (the runners' own ACP agents); undefined for one no plugin knows.
 */
export declare function harnessPlugin(id: string): SlotEntry<'harness'> | undefined;
/** A harness id's entry, if a plugin owns it. */
export declare function harnessEntry(id: string | null | undefined): HarnessEntry | undefined;
/**
 * Whether a bench lets sessions start on a harness: its plugin is on there. A harness no plugin
 * owns has nothing to switch off, so it's allowed (the runner decides). Neither do the drivers'
 * own, which stand in when there are no harness plugins.
 *
 * Once there are harness plugins, a driver's own harness (`claude`, `codex`, an `acp:` agent)
 * that no loaded plugin has belongs to a starter plugin that's turned off or uninstalled for
 * you (Claude Code, say, in an org without it, ENG-11548), so it isn't allowed: the server says
 * the same (`known_owners` in server/src/routes/harnesses.rs), and defaults fall back.
 */
export declare function harnessAllowed(id: string, scope: PluginScope | undefined): boolean;
/** The harness plugins on for a bench (all of them with no bench). */
export declare function harnessPluginsOn(scope: PluginScope | undefined): SlotEntry<'harness'>[];
/**
 * A harness's name: what the runner reported, else its plugin's, else the driver's own name for
 * it (Claude Code, when its plugin is off), else the id.
 */
export declare function harnessLabel(id: string | null | undefined, known?: HarnessStatus[]): string;
/**
 * The reader for a transcript written by `harness` (a session's `transcript_harness`), by its
 * driver. Null (no transcript yet) reads as the default harness's, which is what every transcript
 * was before harnesses; an id no driver has does too.
 */
export declare function transcriptReader(harness: string | null | undefined): TranscriptReader;
/** A harness to offer, and whether a runner reported it (else it's unchecked). */
export type HarnessOption = HarnessStatus & {
    reported: boolean;
};
/**
 * The harnesses to offer on a bench (`scope`; every bench when left out): what the runner
 * reports, or with no runner online the plugins' own, leaving out those whose plugin is off for
 * the bench. The current choice is kept when the runner doesn't have it (a box that's offline,
 * an agent removed from its config), unless the bench has it off.
 */
export declare function pickerOptions(reported: HarnessStatus[], current: string | null, scope?: PluginScope): HarnessOption[];
