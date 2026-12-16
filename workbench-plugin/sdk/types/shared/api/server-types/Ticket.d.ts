/**
 * One ticket on a project, as every provider gives it.
 */
export type Ticket = {
    /**
     * The provider's own id.
     */
    id: string;
    /**
     * The project it's on.
     */
    item_id: string;
    /**
     * How people name it on the project: 3 for T3.
     */
    number: number | null;
    title: string;
    /**
     * What to build and why, and "Done when" criteria, in markdown.
     */
    description: string | null;
    /**
     * One of [`STATUSES`].
     */
    status: string;
    /**
     * The list (an artifact of kind `tasks`) it's in, when the provider keeps lists.
     */
    list_id: string | null;
    /**
     * Its place in the project's order: lower first.
     */
    position: number;
    /**
     * The person who has it.
     */
    assignee_id: string | null;
    /**
     * The agent on the team who has it: `lead`, or a persona's name ("Dex").
     */
    agent: string | null;
    /**
     * The agent session working on it.
     */
    session_id: string | null;
    created_by: string | null;
    created_at: string | null;
    done_at: string | null;
    /**
     * The agent session that made the last change.
     */
    updated_via_session: string | null;
    /**
     * Where it lives outside Workbench, for a provider like Linear.
     */
    url: string | null;
};
