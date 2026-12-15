import type { InboxItem } from '../types';
/** A new inbox entry; the backend fills id, status and created_at. */
export type NewInboxItem = Pick<InboxItem, 'user_id' | 'item_id' | 'session_id' | 'kind' | 'title' | 'body'>;
/** FYI notifications: replies in threads you're in. */
export type Notification = {
    id: string;
    user_id: string;
    item_id: string | null;
    event_id: string | null;
    thread_id: string | null;
    kind: string;
    title: string;
    body: {
        post?: string;
    };
    read_at: string | null;
    created_at: string;
};
/** The inbox and notifications. */
export interface InboxApi {
    /** An inbox item's title only; null when not found. */
    getTitle(id: string): Promise<string | null>;
    /** Put something in someone's inbox (status open). */
    create(row: NewInboxItem): Promise<void>;
    /** Mark an item's open 'review' inbox entries done (everyone's). */
    closeOpenReviewsForItem(itemId: string): Promise<void>;
    /** Your inbox, newest first. */
    list(): Promise<InboxItem[]>;
    /** Close an inbox entry (status done), recording the choice made (null for none) in its body. */
    resolve(id: string, choice: string | null): Promise<void>;
    /** Your FYI notifications, newest first, at most 100. */
    listNotifications(): Promise<Notification[]>;
    /** Mark these notifications read now (those not read already). */
    markNotificationsRead(ids: string[]): Promise<void>;
    /** How many open entries a person's inbox has (an exact count; null if the backend gives none). */
    countOpen(userId: string): Promise<number | null>;
    /** A person's inbox, newest first, at most `limit`; only open entries unless `withDone`. */
    listForUser(userId: string, withDone: boolean, limit: number): Promise<InboxItem[]>;
    /** One of a person's inbox entries: id and status only; null when it isn't theirs or doesn't exist. */
    findStatus(id: string, userId: string): Promise<Pick<InboxItem, 'id' | 'status'> | null>;
    /** One of a person's inbox entries, every column; null when it isn't theirs or doesn't exist. */
    findForUser(id: string, userId: string): Promise<InboxItem | null>;
    /** Mark an entry done, replacing its body (which carries the choice made). */
    complete(id: string, body: InboxItem['body']): Promise<void>;
}
