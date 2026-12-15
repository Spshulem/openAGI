import type { Item, ItemEvent } from '../types';
/** One person's emoji on an event. */
export type EventReaction = {
    event_id: string;
    user_id: string;
    emoji: string;
};
/** A new event row; the backend fills id and created_at. */
export type NewEvent = Pick<ItemEvent, 'item_id' | 'actor_type' | 'kind' | 'summary'> & Partial<Pick<ItemEvent, 'actor_id' | 'session_id' | 'payload'>> & {
    parent_id?: string | null;
};
/** An event with its thread parent (null for a post or activity line). */
export type TimelineEvent = ItemEvent & {
    parent_id: string | null;
};
/** Who the channel router woke for a message, and why (set_routed). */
export type EventRouting = {
    to: {
        session: string;
        label: string;
    }[];
    note: string;
    at: string;
};
/** An item's timeline: events, reactions, pins and routing. */
export interface EventsApi {
    /** Every reaction on an item's events (only event_id, user_id, emoji). */
    listReactionsForItem(itemId: string): Promise<EventReaction[]>;
    /** React to an event with an emoji. */
    addReaction(r: EventReaction): Promise<void>;
    /** Take back a reaction (matches event, user and emoji). */
    removeReaction(r: EventReaction): Promise<void>;
    /** Add an event (a post, reply, or activity line) to an item's timeline. */
    add(event: NewEvent): Promise<void>;
    /** Pin an event to the top of its timeline, or unpin it (rpc pin_event). */
    pin(eventId: string, on: boolean): Promise<void>;
    /** Add an event to an item's timeline, like `add`; resolves to the new event's id. */
    create(event: NewEvent): Promise<string>;
    /** Someone's latest events across items, newest first, at most `limit`. */
    listRecentByActor(actorId: string, limit: number): Promise<ItemEvent[]>;
    /**
     * Events since `since` across the items you can see (optionally one bench's), each with its
     * item (`items`), newest first, at most `limit`.
     */
    listSinceWithItems(since: string, benchId: string | undefined, limit: number): Promise<(ItemEvent & {
        items: Item;
    })[]>;
    /** An item's events (every column), newest first, at most `limit`. */
    listNewest(itemId: string, limit: number): Promise<TimelineEvent[]>;
    /** An item's posts (events with no parent, every column), newest first, at most `limit`. */
    listLatestPosts(itemId: string, limit: number): Promise<TimelineEvent[]>;
    /** An item's posts and replies (kind 'post' or 'reply', every column), newest first, at most `limit`. */
    listLatestMessages(itemId: string, limit: number): Promise<TimelineEvent[]>;
    /**
     * A thread: the root event and its replies, oldest first (only id, parent_id, actor_type,
     * actor_id, session_id, summary, payload, created_at).
     */
    listThread(rootId: string): Promise<Pick<TimelineEvent, 'id' | 'parent_id' | 'actor_type' | 'actor_id' | 'session_id' | 'summary' | 'payload' | 'created_at'>[]>;
    /** The reactions on these events (only event_id, emoji, user_id). */
    listReactions(eventIds: string[]): Promise<EventReaction[]>;
    /** An item's pinned events, oldest pin first (only id, summary, payload, actor_id, pinned_at). */
    listPinned(itemId: string): Promise<(Pick<TimelineEvent, 'id' | 'summary' | 'payload' | 'actor_id'> & {
        pinned_at: string;
    })[]>;
    /** Record which agents the channel router woke for a message (rpc set_routed). */
    setRouted(eventId: string, routed: EventRouting): Promise<void>;
}
