/**
 * A filter on one indexed field. Give one or more; they're ANDed.
 */
export type FieldFilter = {
    eq?: string | number | boolean;
    gt?: string | number | boolean;
    gte?: string | number | boolean;
    lt?: string | number | boolean;
    lte?: string | number | boolean;
};
