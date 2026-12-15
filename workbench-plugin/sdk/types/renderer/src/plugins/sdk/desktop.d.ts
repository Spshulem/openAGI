import type { ProcessStats, RunningAgent } from '../../../../shared/agents';
import type { WorkbenchApi } from '../../../../shared/desktop-api';
export type { ProcessStats, RunningAgent };
type Desktop = Pick<WorkbenchApi, 'agents' | 'stopAll' | 'interrupt' | 'runSchedule' | 'assignTask' | 'mergeSession' | 'openPr' | 'refreshPr' | 'branchChanges'>;
/** The desktop app's calls, or null outside it. */
export declare const desktop: Desktop | null;
/** True inside the desktop app (agents can run here). */
export { hasRunner as onDesktop } from '../../lib/runner';
/** Repositories on this computer: where they're linked, cloning them, and how to copy commands. */
export { copyFor, githubUrl, useCloneProgress, useLocalConfig, useRemoteRunner, useRepoLink, useRunnerWhere } from '../../lib/runner';
/** The agents running on this computer, and the app's memory and CPU (the Agents monitor). */
export type RunningAgents = {
    agents: RunningAgent[];
    stats: ProcessStats | null;
};
/**
 * The agents this app is running right now, across every bench, read again every `everyMs`
 * (8 seconds by default). Empty outside the desktop app. Stop one with `desktop.interrupt(id)`
 * or all of them with `desktop.stopAll()`.
 */
export declare function useRunningAgents(everyMs?: number): RunningAgents;
/** Whether the runner running your agents has sandboxes on (for "in its own sandbox" choices). */
export { useSandboxesOn } from '../../lib/sandboxes';
