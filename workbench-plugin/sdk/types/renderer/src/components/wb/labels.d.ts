import { type LucideIcon } from 'lucide-react';
/**
 * The small grey pill after an agent's name: "Agent", "Agent · Design", "Agent · QA". Pass the
 * agent's short role (`shortRole`), or `children` for anything else.
 */
export declare function RoleBadge({ role, children, className }: {
    role?: string | null;
    children?: React.ReactNode;
    className?: string;
}): React.JSX.Element;
/**
 * The small bordered chip naming the plugin something comes from ("Tickets", "GitHub"), on the
 * right of a panel section or a row. A button when it opens something.
 */
export declare function PluginChip({ name, icon: Icon, onClick, title, className }: {
    name: string;
    icon?: LucideIcon;
    onClick?: () => void;
    title?: string;
    className?: string;
}): React.JSX.Element;
