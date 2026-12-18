import type { Ticket, TicketActivity } from '../types';
import type { NewTicket } from './server-types/NewTicket';
import type { TicketChange } from './server-types/TicketChange';
import type { TicketsProvider } from './server-types/TicketsProvider';
export type { NewTicket, TicketChange, TicketsProvider };
/**
 * Tickets through the `tickets` capability (docs/plugin-system.md, "The tickets capability"):
 * the server hands each call to the plugin providing the ticket's bench (the `tickets` plugin,
 * or one standing in for it, like Linear). A bench without one has no tickets: lists are empty
 * and writes are refused.
 *
 * `viaSession` names the agent session a change is made through; without it, the change is
 * yours, and the ticket's activity says so.
 */
export interface TicketsApi {
    /** The plugin providing a bench's tickets, or null when it has none. */
    providerForBench(benchId: string): Promise<TicketsProvider | null>;
    /** A project's tickets, in order. */
    listForItem(itemId: string): Promise<Ticket[]>;
    /** The tickets on these projects (none asked: none, without a call). */
    listForItems(itemIds: string[]): Promise<Ticket[]>;
    /** The tickets a session works on, in order. */
    listForSession(sessionId: string): Promise<Ticket[]>;
    /** The ticket a session works on (the first, if several); null when it has none. */
    getForSession(sessionId: string): Promise<Ticket | null>;
    /** A ticket. Throws when it's not found or you can't read it. */
    get(id: string): Promise<Ticket>;
    /** Add tickets to a project, in order; returns them. */
    create(itemId: string, tickets: NewTicket[], viaSession?: string): Promise<Ticket[]>;
    /** Change a ticket; returns it. */
    update(id: string, change: TicketChange, viaSession?: string): Promise<Ticket>;
    /** A session takes a ticket: it's linked to the session, given to someone, and in progress. */
    claimForSession(ticketId: string, sessionId: string, assigneeId: string): Promise<void>;
    remove(id: string): Promise<void>;
    /** A ticket's activity, oldest first. */
    listActivity(ticketId: string): Promise<TicketActivity[]>;
    /** Your comment on a ticket. It reaches the agent that has the ticket. */
    comment(ticketId: string, text: string): Promise<TicketActivity>;
    /** An entry on a ticket's activity: `comment`, `note` or `review`. */
    addActivity(ticketId: string, kind: 'comment' | 'note' | 'review', body: Record<string, unknown>, viaSession?: string): Promise<TicketActivity>;
    /** A session's tickets that are todo or doing go to review. */
    moveSessionToReview(sessionId: string): Promise<void>;
    /** A session's tickets that aren't done are done. */
    completeSession(sessionId: string): Promise<void>;
}
