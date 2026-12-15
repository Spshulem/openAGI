import type { SlotEntry } from './registry';
import type { PluginScope, Ticket, TicketStatus } from './sdk/types';
/** The bench's tickets provider, or undefined when tickets are off there (or it's loading). */
export declare function useTicketsProvider(scope: PluginScope | null | undefined): SlotEntry<'tickets'> | undefined;
/** A project's tickets from the bench's provider; none when tickets are off. */
export declare function useTickets(scope: PluginScope | null | undefined, itemId: string | undefined): Ticket[];
/** Every ticket's status on these projects, from the bench's provider; none when tickets are off. */
export declare function useTicketStatuses(scope: PluginScope | null | undefined, itemIds: string[]): {
    itemId: string;
    status: TicketStatus;
}[];
