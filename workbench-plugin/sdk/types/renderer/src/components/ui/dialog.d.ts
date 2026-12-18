import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import * as React from 'react';
declare function Dialog({ ...props }: DialogPrimitive.Root.Props): React.JSX.Element;
/**
 * DialogTrigger - Renders as a <button> element by default
 *
 * ⚠️ IMPORTANT: Do NOT wrap this in another button or use asChild with a button!
 * This will cause "button cannot appear as a descendant of button" errors.
 *
 * ✅ CORRECT USAGE:
 * <DialogTrigger className="...">
 *   <Icon />
 *   Content here
 * </DialogTrigger>
 *
 * ❌ INCORRECT USAGE:
 * <DialogTrigger asChild>
 *   <Button>...</Button>  // Creates nested buttons!
 * </DialogTrigger>
 *
 * If you need custom styling, apply className directly to DialogTrigger.
 * It accepts all standard button props and className for styling.
 */
declare function DialogTrigger({ ...props }: DialogPrimitive.Trigger.Props): React.JSX.Element;
declare function DialogPortal({ ...props }: DialogPrimitive.Portal.Props): React.JSX.Element;
declare function DialogClose({ ...props }: DialogPrimitive.Close.Props): React.JSX.Element;
declare function DialogOverlay({ className, ...props }: DialogPrimitive.Backdrop.Props): React.JSX.Element;
declare function DialogContent({ className, overlayClassName, children, showCloseButton, fullScreenOnPhone, ...props }: DialogPrimitive.Popup.Props & {
    showCloseButton?: boolean;
    /**
     * Below 700px the dialog becomes the whole screen: no frame, no zoom, clear of the notch and
     * the home indicator (docs/responsive.md). For dialogs with a lot in them (Settings, Search).
     */
    fullScreenOnPhone?: boolean;
    /** Scrim override (a form dialog may wear the alert dialog's). */
    overlayClassName?: string;
}): React.JSX.Element;
declare function DialogHeader({ className, ...props }: React.ComponentProps<'div'>): React.JSX.Element;
declare function DialogFooter({ className, showCloseButton, children, ...props }: React.ComponentProps<'div'> & {
    showCloseButton?: boolean;
}): React.JSX.Element;
declare function DialogTitle({ className, ...props }: DialogPrimitive.Title.Props): React.JSX.Element;
declare function DialogDescription({ className, ...props }: DialogPrimitive.Description.Props): React.JSX.Element;
export { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogOverlay, DialogPortal, DialogTitle, DialogTrigger };
