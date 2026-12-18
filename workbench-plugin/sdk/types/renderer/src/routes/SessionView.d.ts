import type { Message, Profile, ProposedEdit, Session } from '../../../shared/types';
import { type AgentDef } from '../../../shared/packs';
import { type AgentKind } from '../lib/wb';
export declare function SessionView(): React.JSX.Element;
export declare function Composer({ sessionId, agentName, onSend }: {
    sessionId?: string;
    agentName: string;
    /** Send somewhere other than an existing session (e.g. start a new thread). */
    onSend?: (text: string) => Promise<void>;
}): React.JSX.Element;
export declare function MessageRow({ message: m, session, agent, people, edits, grouped, speaker }: {
    message: Message;
    session: Session;
    agent: AgentDef;
    people: Map<string, Profile>;
    edits: ProposedEdit[];
    grouped: boolean;
    /** Who the agent is here (Dex, the lead engineer…), with its glyph and tag. */
    speaker?: {
        name: string;
        kind?: AgentKind;
        tag?: string;
    };
}): React.JSX.Element;
