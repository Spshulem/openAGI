/**
 * The three width ranges the app lays out for (docs/responsive.md):
 *
 * - wide: 1200px and up. Rail, sidebar, main pane, one side column.
 * - medium: 700 to 1199px. Rail; the sidebar is a drawer; side columns slide over.
 * - phone: under 700px. A bottom tab bar; one pane; everything else is pushed or a sheet.
 *
 * The numbers come from the mockups and are starting points, so they live here and only here.
 * CSS can't import them: the `phone:` / `medium:` / `wide:` variants in `assets/main.css` repeat
 * them, and `test/width-range.test.ts` fails if the two drift apart.
 */
export type WidthRange = 'phone' | 'medium' | 'wide';
/** The lowest window width, in CSS pixels, of each range above phone. */
export declare const WIDTH_RANGE_MIN: {
    readonly medium: 700;
    readonly wide: 1200;
};
/** The phone floor for anything tappable: 44px high (and wide, for icon buttons). */
export declare const TOUCH_TARGET_PX = 44;
/** Which range a window `width` (CSS pixels) falls in. */
export declare function widthRangeFor(width: number): WidthRange;
/**
 * Media queries for the two boundaries. Ask these rather than reading `innerWidth`, so React
 * agrees with the CSS variants on the same frame (see `hooks/use-mobile.ts`).
 */
export declare const WIDTH_RANGE_QUERY: {
    readonly medium: "(min-width: 700px)";
    readonly wide: "(min-width: 1200px)";
};
/** The range from the two boundary queries' answers. */
export declare function widthRangeFromQueries(atLeastMedium: boolean, atLeastWide: boolean): WidthRange;
