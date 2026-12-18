import { type UseQueryResult } from '@tanstack/react-query';
import type { Session } from '../../../shared/types';
import { type PortsView, type SandboxesOverview, type SandboxMethod, type SandboxView } from '../../../shared/sandboxes';
/**
 * Sandboxes (ENG-11373), read live from the runner that runs your agents: the `sandboxes` and
 * `ports` runner methods, through runner_requests. The desktop app calls them through its main
 * process like every runner call; in a plain browser (no main process) the page sends the
 * runner_requests itself, to your active runner. Nothing about sandboxes is stored on the
 * server except where each session runs (`sessions.sandbox`), so with the runner offline the
 * app says so rather than showing stale numbers.
 */
/** No runner of yours is online to ask. */
export declare class RunnerOffline extends Error {
    constructor();
}
/** Call a sandbox runner method; throws the runner's refusal, or RunnerOffline. */
export declare function sandboxCall<T>(method: SandboxMethod, args: unknown[], ctx: {
    me: string;
    runnerId: string | null;
}): Promise<T>;
/** Where sandbox calls go: you, and your runner (the one running your agents). */
export declare function useSandboxTarget(): {
    me: string;
    runnerId: string | null;
    runnerName: string | null;
    loading: boolean;
};
/** A sandbox's CPU use over the last two polls (% of one CPU); null until there are two. */
export declare function sandboxCpu(name: string): number | null;
/**
 * Your runner's sandboxes. `live`: poll every few seconds (the sandbox page); else every
 * half minute (enough to know whether to show the sandbox entry at all).
 */
export declare function useSandboxes(live?: boolean): UseQueryResult<SandboxesOverview> & {
    target: ReturnType<typeof useSandboxTarget>;
};
/**
 * Whether to show sandboxes for a project: its runner has them on, or one of its sessions has
 * run in one (so a runner that's offline still shows the entry, saying so). Runners without
 * sandboxes show nothing new.
 */
export declare function useShowsSandboxes(sessions: Pick<Session, 'sandbox'>[]): boolean;
/** Whether your runner has sandboxes on (for the "own sandbox" choices). */
export declare function useSandboxesOn(): boolean;
/** What listens in a project's sandbox, and its forwards. */
export declare function usePorts(itemId: string, enabled: boolean): UseQueryResult<PortsView>;
/** Run a sandbox or port action; refreshes the sandboxes and ports after. */
export declare function useSandboxAction(): (method: SandboxMethod, args: unknown[]) => Promise<unknown>;
export type { SandboxView };
