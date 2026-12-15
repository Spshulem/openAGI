/**
 * Where a page's sidebar (Home's or a bench's) sits: `fixed` beside the page (wide), or in a
 * `drawer` from the left that a button at the left of the top bar opens (medium). The shell picks
 * one per width range (docs/responsive.md) with `SidebarModeProvider`
 * (`components/shell/PageSidebar.tsx`).
 */
export type SidebarMode = 'fixed' | 'drawer';
export interface SidebarState {
    mode: SidebarMode;
    /** The drawer is open. Always false when the sidebar is fixed. */
    open: boolean;
    setOpen: (open: boolean) => void;
}
export declare const SidebarContext: import("react").Context<SidebarState>;
export declare function useSidebarMode(): SidebarState;
