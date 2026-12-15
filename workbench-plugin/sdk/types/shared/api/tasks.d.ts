import type { Task, TaskActivity } from '../types';
/** A new task activity entry; the backend fills id and created_at. */
export type NewTaskActivity = Pick<TaskActivity, 'task_id' | 'item_id' | 'actor_type' | 'actor_id' | 'session_id' | 'kind' | 'body'>;
/** A new task row; the backend fills id, number and timestamps (list_id defaults to the first list). */
export type NewTask = Pick<Task, 'item_id' | 'text' | 'description' | 'status' | 'position' | 'created_by'> & Partial<Pick<Task, 'list_id' | 'updated_via_session'>>;
/** Tasks (tickets) and their activity. */
export interface TasksApi {
    /** The task a session works on (the first one, if several); null when it has none. */
    getForSession(sessionId: string): Promise<Task | null>;
    /** The task a session works on (the first one, if several): id and item_id only; null when none. */
    getRefForSession(sessionId: string): Promise<Pick<Task, 'id' | 'item_id'> | null>;
    /** Move a session's tasks that are todo or doing to review. */
    moveSessionTasksToReview(sessionId: string): Promise<void>;
    /** Mark a session's tasks done (those not done already). */
    completeSessionTasks(sessionId: string): Promise<void>;
    /** Add an entry to a task's activity. */
    addActivity(row: NewTaskActivity): Promise<void>;
    /** A task, every column. Throws when not found. */
    get(id: string): Promise<Task>;
    /** Change a task's fields. */
    update(id: string, patch: Partial<Omit<Task, 'id'>>): Promise<void>;
    /** An item's tasks, only session_id, text and status (which session has which task). */
    listSessionLinks(itemId: string): Promise<Pick<Task, 'session_id' | 'text' | 'status'>[]>;
    /**
     * The text of the task a session works on; null when it has none. Throws when it has
     * several (maybeSingle).
     */
    getTextForSession(sessionId: string): Promise<Pick<Task, 'text'> | null>;
    /** The tasks on these items, only id, item_id and status. No order. */
    listStatusesForItems(itemIds: string[]): Promise<Pick<Task, 'id' | 'item_id' | 'status'>[]>;
    /** Add a task (to a list when `listId` is given, else the item's first); returns it. */
    add(t: {
        itemId: string;
        listId?: string;
        text: string;
        createdBy: string;
    }): Promise<Task>;
    /**
     * A person changes a task: saves `patch` and clears updated_via_session, so the activity
     * doesn't credit the last agent that touched it. Returns the updated task.
     */
    updateByPerson(id: string, patch: Partial<Task>): Promise<Task>;
    /** Link a task to a session and give it to someone, status doing. */
    claimForSession(taskId: string, sessionId: string, assigneeId: string): Promise<void>;
    remove(id: string): Promise<void>;
    /** A task's activity, oldest first. */
    listActivity(taskId: string): Promise<TaskActivity[]>;
    /** A person's comment on a task. */
    comment(task: Pick<Task, 'id' | 'item_id'>, authorId: string, text: string): Promise<void>;
    /** An item's tasks, every column, by position (all lists mixed). */
    listForItem(itemId: string): Promise<Task[]>;
    /** Add tasks in one write; returns each new one's number and text (only those). */
    addMany(rows: NewTask[]): Promise<Pick<Task, 'number' | 'text'>[]>;
}
