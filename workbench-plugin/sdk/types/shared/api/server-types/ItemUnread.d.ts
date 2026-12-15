/**
 * `GET /sessions/unread?bench_id=`: one row per project with something unread for you.
 */
export type ItemUnread = {
    item_id: string;
    /**
     * Messages from anyone but you since you last opened each of its sessions.
     */
    unread: number;
};
