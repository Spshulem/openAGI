import { type LucideIcon } from 'lucide-react';
/**
 * One line of a Details section: an icon (or anything in `lead`), a label, and on the right
 * whatever describes it (a version, a count, a chip, an avatar). The whole line opens it.
 */
export declare function DetailRow({ icon: Icon, lead, label, right, onClick, title, className }: {
    icon?: LucideIcon;
    lead?: React.ReactNode;
    label: React.ReactNode;
    right?: React.ReactNode;
    onClick: () => void;
    title?: string;
    className?: string;
}): React.JSX.Element;
/** The last line of a section: "All 6 tickets", "All files". Opens the full list as a tab. */
export declare function AllRow({ label, onClick }: {
    label: string;
    onClick: () => void;
}): React.JSX.Element;
