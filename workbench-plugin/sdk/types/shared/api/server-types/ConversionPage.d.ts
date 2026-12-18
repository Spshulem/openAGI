import type { ConversionRow } from "./ConversionRow";
export type ConversionPage = {
    rows: Array<ConversionRow>;
    /**
     * Pass as `after` for the next page; null on the last.
     */
    next: string | null;
};
