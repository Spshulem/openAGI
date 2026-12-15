import { type LucideIcon } from 'lucide-react';
/**
 * A titled block of a panel. On the right of the header: a "+" when `onAdd` is given, and/or
 * anything in `right` (a plugin chip, ticket pips, an open-as-tab icon). Sections after the first
 * are divided by a rule. Other props go to the <section> (drop handlers, say).
 */
export declare function PanelSection({ title, onAdd, addLabel, right, children, className, ...props }: Omit<React.ComponentProps<'section'>, 'title'> & {
    title: React.ReactNode;
    onAdd?: () => void;
    /** Accessible name of the "+" (default "Add to {title}"). */
    addLabel?: string;
    right?: React.ReactNode;
    children?: React.ReactNode;
    className?: string;
}): React.JSX.Element;
/** The dashed box an empty section shows: one or two lines of grey text, saying what lands here. */
export declare function EmptyBox({ children, className }: {
    children: React.ReactNode;
    className?: string;
}): React.JSX.Element;
/**
 * One property: icon and label on the left, its value on the right. The value is the caller's:
 * a `PropertyValue` that opens a picker (status, lead, due), a `PropertyText` that edits in
 * place (description), or plain content.
 */
export declare function PropertyRow({ icon: Icon, label, children, className }: {
    icon: LucideIcon;
    label: string;
    children: React.ReactNode;
    className?: string;
}): React.JSX.Element;
/**
 * A property's value as a button: hover shows it can be changed. Spreads its props, so it works
 * as a menu, popover or date picker trigger (`asChild` / `render`). With no children it says
 * "Empty".
 */
export declare function PropertyValue({ children, className, placeholder, ...props }: React.ComponentProps<'button'> & {
    placeholder?: string;
}): React.JSX.Element;
/**
 * A text property edited where it sits: click to edit, Enter or click away to save, Escape to
 * cancel. `multiline` wraps and grows (Shift+Enter for a new line), for a description.
 */
export declare function PropertyText({ value, onCommit, label, placeholder, multiline, disabled, display, maxLength, defaultEditing }: {
    value: string;
    onCommit: (next: string) => void;
    /** Accessible name of the field, usually the row's label. */
    label: string;
    placeholder?: string;
    multiline?: boolean;
    disabled?: boolean;
    /** What it shows while not editing, when that differs from the text edited ($12,000). */
    display?: React.ReactNode;
    maxLength?: number;
    /** Start out editing (a property just added). */
    defaultEditing?: boolean;
}): React.JSX.Element;
/**
 * The last row of a property list: "+ Add a property". Spreads its props, so it works as a
 * popover or menu trigger (`render`).
 */
export declare function AddPropertyRow({ label, className, ...props }: React.ComponentProps<'button'> & {
    label?: string;
}): React.JSX.Element;
