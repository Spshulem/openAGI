/**
 * The colors a bench can have (its avatar on the rail): the one definition, for the app, the
 * shared pieces (`lib/wb-pieces`, `components/wb/bench-avatar`) and the API types. Keep in step
 * with `BENCH_COLORS` in `server/src/routes/benches.rs`.
 *
 * The first eight are the categorical chart slots, in their order (`violet` is `--chart-cat-1`,
 * `red` `--chart-cat-2`, …), and the order new benches take them. `gray` is a choice, never a
 * default: on the rail it reads as "disabled".
 */
export declare const BENCH_COLORS: readonly ["violet", "red", "green", "blue", "amber", "pink", "teal", "lime", "gray"];
export type BenchColor = (typeof BENCH_COLORS)[number];
/** The colors a bench gets by default: all but gray, in the order new benches take them. */
export declare const DEFAULT_BENCH_COLORS: readonly BenchColor[];
export declare function isBenchColor(value: unknown): value is BenchColor;
/** The CSS variable a bench color is drawn with: `--chart-cat-N`, or `--fg-tertiary` for gray. */
export declare function benchColorVar(color: BenchColor): string;
