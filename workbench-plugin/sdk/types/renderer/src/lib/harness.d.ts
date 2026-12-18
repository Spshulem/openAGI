import type { HarnessStatus, RunnerInfo } from '../../../shared/api/runners';
import type { Bench, Profile } from '../../../shared/types';
import { type PluginScope } from '../plugins';
/**
 * Harnesses: the coding agents a session can run on, as the person's runners report them
 * (`runners.harnesses`). Each comes from a harness plugin (the `harness` slot), which names it
 * and says how to set it up; `@/plugins` has those lookups and the picker's options.
 */
export { DEFAULT_HARNESS, harnessLabel, pickerOptions } from '../plugins';
/** A harness and model; a null harness means "inherit" (the bench's default, or yours). */
export type AgentChoice = {
    harness: string | null;
    model: string | null;
};
/** "Codex · gpt-5" or "Claude Code" (the harness's default model). */
export declare function agentLabel(harness: string | null | undefined, model: string | null | undefined, known?: HarnessStatus[]): string;
export type Readiness = 'ready' | 'not_installed' | 'signed_out';
/** Whether a harness can run a session now. An unknown sign-in (`null`) counts as ready. */
export declare function readiness(h: HarnessStatus): Readiness;
export declare const READINESS_LABEL: Record<Readiness, string>;
/** What to tell the person about a harness that isn't ready: the runner's help, else its plugin's. */
export declare function setupHelp(h: HarnessStatus, runnerName?: string): string | null;
/**
 * Your online runners, and the harnesses on the one that runs your agents: the active one
 * (your box, or this computer while the box is paused), else the most recently seen.
 */
export declare function useHarnesses(): {
    runners: RunnerInfo[];
    /** The runner new sessions run on, if one is online. */
    runner: RunnerInfo | null;
    harnesses: HarnessStatus[];
    loading: boolean;
};
/** The default for your new sessions on a bench: yours if you set one, else the bench's. */
export declare function defaultAgent(bench: Bench | undefined, me: Profile | undefined): AgentChoice;
/**
 * `choice` if the bench lets sessions start on its harness, else the first harness it does
 * allow (with that harness's default model). Unchanged when it allows none.
 */
export declare function agentForBench(choice: AgentChoice, scope: PluginScope | undefined, reported: HarnessStatus[]): AgentChoice;
