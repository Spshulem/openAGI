import type { Session } from '../../../shared/types';
import type { AgentKind } from '../lib/wb';
/** The Manager, pinned at the top of the sidebar: one ongoing chat that sees every bench. */
export declare function ManagerRow({ active, onClick }: {
    active: boolean;
    onClick: () => void;
}): React.JSX.Element;
/**
 * The Manager: one ongoing chat with an agent that sees every bench and project. It's the first
 * row of the Home sidebar and fills Home's page when nothing else is picked; it summarises what
 * changed and answers questions across projects.
 */
export declare function ManagerChat(): React.JSX.Element;
/** A session's messages as a chat: the Manager's thread, or a scheduled run. */
export declare function Thread({ thread, speaker, busy, className }: {
    thread: Session;
    speaker?: {
        name: string;
        kind: AgentKind;
    };
    busy?: string;
    /** On the list inside the scroller: Home centers the Manager's chat in a column. */
    className?: string;
}): React.JSX.Element;
