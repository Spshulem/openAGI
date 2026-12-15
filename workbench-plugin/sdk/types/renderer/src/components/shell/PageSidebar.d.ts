import { type ReactNode } from 'react';
import { type SidebarMode } from '../../lib/sidebar-mode';
/**
 * The sidebar at medium width (docs/responsive.md): pages wrap their sidebar in `PageSidebar` and
 * put a `SidebarButton` first in their top bar. Both do nothing when the sidebar is fixed (wide).
 */
export declare function SidebarModeProvider({ mode, children }: {
    mode: SidebarMode;
    children: ReactNode;
}): React.JSX.Element;
/** A page's sidebar: as it is when fixed, or inside a drawer from the left. */
export declare function PageSidebar({ label, children }: {
    /** The drawer's accessible name. */
    label: string;
    children: ReactNode;
}): React.JSX.Element;
/** Opens the sidebar drawer. Nothing when the sidebar is fixed. */
export declare function SidebarButton({ className }: {
    className?: string;
}): React.JSX.Element | null;
/** A top bar holding only the sidebar button, for pages without one of their own. */
export declare function SidebarButtonBar(): React.JSX.Element | null;
