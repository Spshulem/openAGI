/**
 * A ticket to add.
 */
export type NewTicket = {
    title: string;
    description?: string;
    /**
     * `todo` when left out.
     */
    status?: string;
    /**
     * The list to add it to; the project's first when left out.
     */
    list_id?: string;
    /**
     * Its place; after the rest when left out.
     */
    position?: number;
    assignee_id?: string;
    agent?: string;
    session_id?: string;
};
