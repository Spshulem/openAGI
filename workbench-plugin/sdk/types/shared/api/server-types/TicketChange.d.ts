/**
 * A change to a ticket. A field left out stays; a nullable one set to `null` is cleared.
 */
export type TicketChange = {
    title?: string;
    description?: string | null;
    status?: string;
    position?: number;
    list_id?: string;
    assignee_id?: string | null;
    agent?: string | null;
    session_id?: string | null;
};
