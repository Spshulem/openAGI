/**
 * The Workbench design language (design handoff v1, section 6): status squares, ticket pips,
 * agent (square) and person (circle) avatars, count chips, tags, chips, and group
 * headers. Built once here; screens compose them.
 */
import type { Profile } from '../../../shared/types';
import { type AgentKind, type PipState, type WbStatus } from '../lib/wb';
/** Status is always a small square plus words; the square alone is never the only signal. */
export declare function StatusSquare({ status, className, title }: {
    status: WbStatus;
    className?: string;
    title?: string;
}): React.JSX.Element;
/** One pip per ticket, ordered done, failing, in progress, not started. */
export declare function TicketPips({ pips, className }: {
    pips: PipState[];
    className?: string;
}): React.JSX.Element;
/** Agents are squares; people are circles. That is how they're told apart at a glance. */
export declare function AgentAvatar({ kind, size, title, className }: {
    kind: AgentKind;
    size?: 'sm' | 'lg';
    title?: string;
    className?: string;
}): React.JSX.Element;
export declare function Person({ person, size, className }: {
    person?: Pick<Profile, 'initials' | 'name' | 'avatar_url'> | null;
    size?: 'sm' | 'lg';
    className?: string;
}): React.JSX.Element;
/** Only for "needs you" and "new" counts. Neutral counts are plain mono text (`Count`). */
export declare function CountChip({ children, className }: {
    children: React.ReactNode;
    className?: string;
}): React.JSX.Element;
export declare function Count({ children, className }: {
    children: React.ReactNode;
    className?: string;
}): React.JSX.Element;
/** Tiny mono label: Agent, Decision, Approval… The accent variant is for things needing you. */
export declare function Tag({ children, accent, className }: {
    children: React.ReactNode;
    accent?: boolean;
    className?: string;
}): React.JSX.Element;
/** A bordered inline item: a commit, a ticket, a review result, a link. */
export declare function Chip({ children, className, onClick, title }: {
    children: React.ReactNode;
    className?: string;
    onClick?: () => void;
    title?: string;
}): React.JSX.Element;
/** A list's group header: mono label and count, no band. "Needs you" uses the accent. */
export declare function GroupHeader({ label, count, accent, id, onClick, folded }: {
    label: string;
    count?: number;
    accent?: boolean;
    id?: string;
    onClick?: () => void;
    folded?: boolean;
}): React.JSX.Element;
