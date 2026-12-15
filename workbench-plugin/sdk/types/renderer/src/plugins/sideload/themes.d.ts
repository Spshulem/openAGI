export type PluginTheme = {
    /** `<plugin id>/<index in contributes.themes>`. */
    id: string;
    pluginId: string;
    name: string;
    appearance?: 'dark' | 'light';
    tokens: Record<string, string>;
    dark: Record<string, string>;
    light: Record<string, string>;
};
/** The tokens a theme may set: the app's color tokens. */
export declare const THEME_TOKENS: ReadonlySet<string>;
/** A theme file, checked. `skipped` says what was left out. Null when it isn't a theme at all. */
export declare function parseTheme(json: unknown, pluginId: string, index: number, fallbackName: string): {
    theme: PluginTheme;
    skipped: string[];
} | null;
/**
 * The CSS that puts a theme on: on `:root.dark` and `:root.light`, which outrank theme.css's
 * `.dark` and `.light`.
 */
export declare function themeCss(t: PluginTheme): string;
/** Which theme is on, given the themes on offer, best-ranked plugin first, and your own pick. */
export declare function activeTheme(themes: readonly (PluginTheme & {
    rank: number;
    required: boolean;
})[], picked: string | null): PluginTheme | null;
