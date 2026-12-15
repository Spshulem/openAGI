import type { Unsubscribe } from './types';
export type ChangeEvent = 'INSERT' | 'UPDATE' | 'DELETE';
/** One row changing in a table the signed-in person can read. */
export type TableChange<Row = Record<string, unknown>> = {
    table: string;
    event: ChangeEvent;
    /** The row after the change (empty for a delete). */
    row: Row;
    /** What's known of the row before the change. */
    old: Partial<Row>;
};
/** Which changes to hear about: a table, optionally one kind of change and one column value. */
export type TableWatch = {
    table: string;
    /** Every kind of change when left out. */
    event?: ChangeEvent | '*';
    where?: {
        column: string;
        equals: string;
    };
    onChange: (change: TableChange) => void;
};
export type SubscriptionStatus = 'SUBSCRIBED' | 'TIMED_OUT' | 'CLOSED' | 'CHANNEL_ERROR';
/** Sends the live text an agent is typing in a session. */
export type DraftStream = {
    send(text: string): Promise<void>;
    close(): Promise<void>;
};
/** This window's place in a shared presence room. */
export type PresenceRoom<T> = {
    /** Share (or update) where this window is. */
    track(state: T): Promise<void>;
    leave(): Promise<void>;
};
/**
 * The rows a runner reacts to, as they change (Workbench server only): your sessions' messages,
 * your own timeline posts, your runner requests and runners, and channel messages on your
 * benches still waiting for a runner. `event` is INSERT, UPDATE or DELETE; `old` is empty.
 */
export type RowFeedTable = 'messages' | 'events' | 'runner_requests' | 'runners';
export type RowFeed = {
    /** Stop listening. */
    close(): Promise<void>;
};
/** Live updates: row changes, agents' typing, and who is where. */
export interface RealtimeApi {
    /**
     * One subscription (named `name`) for a set of row changes. `onStatus` hears how joining goes;
     * the subscription is live once it reports SUBSCRIBED.
     */
    onTableChanges(name: string, watches: TableWatch[], onStatus?: (status: SubscriptionStatus) => void): Unsubscribe;
    /** The live text an agent is typing in a session (the `session-stream` draft broadcast). */
    onDraft(sessionId: string, cb: (text: string) => void): Unsubscribe;
    /** Start sending a session's draft text (the runner side of `onDraft`). */
    draftStream(sessionId: string): DraftStream;
    /**
     * Join a presence room as `key` (one person may have several windows). `onSync` gets everyone
     * in it, by key, whenever it changes; `onJoined` fires once this window may `track`.
     */
    joinPresence<T extends object>(room: string, key: string, handlers: {
        onSync: (state: Record<string, T[]>) => void;
        onJoined: () => void;
    }): PresenceRoom<T>;
    /**
     * After live updates come back from a dropped connection: whatever was sent meanwhile is lost,
     * so refetch what's on screen.
     */
    onReconnect(cb: () => void): Unsubscribe;
    /**
     * Row changes for a runner. Listens on `user:<userId>` and on `bench:<id>` for each of your benches,
     * following bench membership as it changes. `onStatus` hears SUBSCRIBED once the user feed is
     * live (and again after a reconnect).
     */
    rowFeed(userId: string, onRow: (change: TableChange & {
        table: RowFeedTable;
    }) => void, onStatus?: (status: SubscriptionStatus) => void): RowFeed;
    /** Carry this token on live updates (they're filtered by who you are). */
    setToken(token: string): Promise<void>;
    /** Close every subscription this client opened. */
    closeAll(): Promise<void>;
}
