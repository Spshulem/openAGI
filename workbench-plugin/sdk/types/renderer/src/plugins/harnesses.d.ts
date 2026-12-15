/**
 * The `harness` capability in the app: the harness plugins' entries (the `harness` slot), looked
 * up by harness id. No React, so it's tested under Node; `lib/harness.ts` adds the runner's
 * reports on top.
 *
 * Every entry applies everywhere (a session's label and transcript don't change when a bench
 * turns its harness off). What a bench may start sessions on is `harnessAllowed`: harnesses whose
 * plugin is on there. The runner refuses the others (`harness::for_session`).
 */
import type { HarnessStatus } from '../../../shared/api/runners';
import type { TranscriptReader } from '../../../shared/transcript/types';
import { type SlotEntry } from './registry';
import type { HarnessEntry, PluginScope } from './sdk/types';
/**
 * The harness of sessions, benches and transcripts that don't name one: the server's default
 * (`DEFAULT_HARNESS` in server/src/harness.rs), which was the only harness before there were
 * others. A stored value, not a choice the app makes.
 */
export declare const DEFAULT_HARNESS = "claude";
/** The plugin that owns a harness id, with its entry; undefined for one no plugin knows. */
export declare function harnessPlugin(id: string): SlotEntry<'harness'> | undefined;
/** A harness id's entry, if a plugin owns it. */
export declare function harnessEntry(id: string | null | undefined): HarnessEntry | undefined;
/**
 * Whether a bench lets sessions start on a harness: its plugin is on there. A harness no plugin
 * owns has nothing to switch off, so it's allowed (the runner decides).
 */
export declare function harnessAllowed(id: string, scope: PluginScope | undefined): boolean;
/** The harness plugins on for a bench (all of them with no bench). */
export declare function harnessPluginsOn(scope: PluginScope | undefined): SlotEntry<'harness'>[];
/** A harness's name: what the runner reported, else its plugin's, else the id. */
export declare function harnessLabel(id: string | null | undefined, known?: HarnessStatus[]): string;
/**
 * The reader for a transcript written by `harness` (a session's `transcript_harness`). Null (no
 * transcript yet) reads as the default harness's, which is what every transcript was before
 * harnesses; one no plugin owns does too.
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
