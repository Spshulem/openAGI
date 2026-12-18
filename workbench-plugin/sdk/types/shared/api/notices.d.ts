/** A session_notices row (every column the app reads). */
export type SessionNoticeRow = {
    id: string;
    session_id: string;
    kind: string;
    from_user: string | null;
    from_session: string | null;
    body: Record<string, unknown>;
    read_at: string | null;
    created_at: string;
};
/** A notice for a session's agent, as the runner hands it over. */
export type Notice = {
    id: string;
    session_id: string;
    item_id: string;
    kind: 'spec' | 'merge' | 'overlap' | 'message';
    from_session: string | null;
    from_user: string | null;
    body: Record<string, any>;
    created_at: string;
};
/** A new notice; the backend fills id and created_at. */
export type NewNotice = Omit<Notice, 'id' | 'created_at'> & {
    needs_owner?: boolean;
};
/** Notices sessions leave each other (session_notices). */
export interface NoticesApi {
    /**
     * What a session heard and said: notices sent to it, and the `message` notices it sent to
     * other sessions; oldest first.
     */
    listHeardAndSent(sessionId: string): Promise<SessionNoticeRow[]>;
    /** Send notices (one insert). */
    send(notices: NewNotice[]): Promise<void>;
    /** A session's unread notices (read_at null), oldest first. */
    listUnread(sessionId: string): Promise<Notice[]>;
    /** Mark notices read, now. */
    markRead(ids: string[]): Promise<void>;
    /** An item's overlap notices: only session_id, from_session and body. */
    listOverlaps(itemId: string): Promise<Pick<Notice, 'session_id' | 'from_session' | 'body'>[]>;
}
