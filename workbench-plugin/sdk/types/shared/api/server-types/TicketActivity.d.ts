/**
 * One entry in a ticket's activity.
 */
export type TicketActivity = {
    id: string;
    ticket_id: string;
    item_id: string;
    /**
     * user | agent | system
     */
    actor_type: string;
    actor_id: string | null;
    session_id: string | null;
    /**
     * created | status | assign | comment | note | review, or the provider's own.
     */
    kind: string;
    body: Record<string, any>;
    created_at: string;
};
