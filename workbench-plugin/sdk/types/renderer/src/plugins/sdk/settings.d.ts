/**
 * The pieces a Settings page is built from, shared by the app's own pages and plugins' groups
 * (the `settings.group` slot), so both look the same.
 */
/** A labelled card of setting rows. */
export declare function SettingsGroup({ label, children }: {
    label: string;
    children: React.ReactNode;
}): React.JSX.Element;
/** A setting row: what it is and what it means, and its control on the right. */
export declare function SettingsRow({ title, hint, children }: {
    title: React.ReactNode;
    hint?: React.ReactNode;
    children?: React.ReactNode;
}): React.JSX.Element;
