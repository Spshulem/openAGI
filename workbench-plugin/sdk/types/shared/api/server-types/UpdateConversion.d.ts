import type { CollectionConversion } from "./CollectionConversion";
/**
 * A conversion session: converted rows are sent to it, and the update names it.
 */
export type UpdateConversion = {
    id: string;
    install_id: string;
    from_version: string;
    to_version: string;
    /**
     * It's dropped this long after its last batch.
     */
    expires_at: string;
    /**
     * What's still to convert, by collection.
     */
    collections: Array<CollectionConversion>;
};
