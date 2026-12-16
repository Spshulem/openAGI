import type { Bench } from '../../../../shared/types';
/**
 * Surfaces missing runner or CLI auth/install problems right above a composer instead of letting
 * messages hang silently. Offers a 1-click switch when another CLI (e.g. Codex) is already ready.
 */
export declare function AgentReadinessBanner({ bench, sessionHarness, className }: {
    bench?: Bench;
    sessionHarness?: string | null;
    className?: string;
}): React.JSX.Element | null;
