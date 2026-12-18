/** Non-component pieces of the design language: status vocabulary, agent kinds, derived state. */
import type { TicketStatus } from '../../../shared/types';
export type WbStatus = 'needs' | 'working' | 'blocked' | 'idle' | 'done';
export declare const STATUS_LABEL: Record<WbStatus, string>;
export type PipState = 'done' | 'failing' | 'doing' | 'todo';
export type AgentKind = 'lead' | 'qa' | 'design' | 'copy' | 'security' | 'helper' | 'sales' | 'manager';
/** Which glyph and tint an agent gets, from its name or role. */
export declare function agentKind(nameOrRole: string | null | undefined): AgentKind;
/** One name per role everywhere: "QA", "Design" (handoff 3.5), whatever the specialist row says. */
export declare function shortRole(role: string | null | undefined): string | undefined;
/** The glyphs a specialist can pick from, with what each is for. */
export declare const GLYPHS: {
    kind: AgentKind;
    label: string;
}[];
/** A specialist's glyph: the one it picked, or a guess from its name and role for older rows. */
export declare function specialistKind(sp: {
    glyph?: AgentKind | null;
    role?: string | null;
    name?: string | null;
}): AgentKind;
/** The width of the sidebars next to the rail: Home's and every bench's. */
export declare const SIDEBAR_WIDTH = "w-[300px]";
/** The same width in px, for the medium-width sidebar drawer. */
export declare const SIDEBAR_PX = 300;
/** A project's tickets as pips. Review counts as in progress; "failing" needs a failing signal. */
export declare function ticketPips(tickets: {
    status: string;
}[]): PipState[];
/** A ticket's statuses, in the order the Tickets tab lists them. */
export declare const TICKET_STATUSES: {
    id: TicketStatus;
    label: string;
    sq: WbStatus;
}[];
