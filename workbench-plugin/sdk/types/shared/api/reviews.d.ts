import type { Review } from '../types';
/** A new review loop; the rest of its columns take their defaults. */
export type NewReview = Pick<Review, 'item_id' | 'owner_id' | 'specialist_id' | 'requester_session' | 'reviewer_session' | 'url' | 'focus' | 'rounds_allowed'>;
/** Reviews of a session's work by specialists. */
export interface ReviewsApi {
    /** A review by id. Throws when it isn't found. */
    get(id: string): Promise<Review>;
    /** The newest review loop a working session has with a specialist; null when there's none. */
    latestFor(requesterSession: string, specialistId: string): Promise<Review | null>;
    /** The newest review a reviewer session works on; null when there's none. */
    latestForReviewer(reviewerSession: string): Promise<Review | null>;
    /** Start a review loop; returns the new row. */
    create(row: NewReview): Promise<Review>;
    /** Change a review's fields. */
    update(id: string, patch: Partial<Omit<Review, 'id' | 'created_at'>>): Promise<void>;
    /** How many reviews a session has asked for (any status); null when the count isn't known. */
    countRequestedBy(requesterSession: string): Promise<number | null>;
    /** How many of a session's reviews are in progress (status 'reviewing'); null when unknown. */
    countReviewingFor(requesterSession: string): Promise<number | null>;
    /** An item's review loops, newest first. */
    listForItem(itemId: string): Promise<Review[]>;
    /** An item's reviews, only reviewer_session, requester_session, specialist_id and status. */
    listPairsForItem(itemId: string): Promise<Pick<Review, 'reviewer_session' | 'requester_session' | 'specialist_id' | 'status'>[]>;
    /**
     * The newest review a session asked for, from any specialist: only status, round,
     * rounds_allowed and reviewer_session. Null when there's none.
     */
    latestForRequester(requesterSession: string): Promise<Pick<Review, 'status' | 'round' | 'rounds_allowed' | 'reviewer_session'> | null>;
}
