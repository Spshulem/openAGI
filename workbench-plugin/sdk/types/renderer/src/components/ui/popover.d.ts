import { Popover as PopoverPrimitive } from '@base-ui/react/popover';
import * as React from 'react';
declare function Popover({ ...props }: PopoverPrimitive.Root.Props): React.JSX.Element;
/**
 * PopoverTrigger - Renders as a <button> element by default
 *
 * ⚠️ IMPORTANT: Do NOT wrap this in another button or use asChild with a button!
 * This will cause "button cannot appear as a descendant of button" errors.
 *
 * ✅ CORRECT USAGE:
 * <PopoverTrigger className="...">
 *   <Icon />
 *   Content here
 * </PopoverTrigger>
 *
 * ❌ INCORRECT USAGE:
 * <PopoverTrigger asChild>
 *   <Button>...</Button>  // Creates nested buttons!
 * </PopoverTrigger>
 *
 * If you need custom styling, apply className directly to PopoverTrigger.
 * It accepts all standard button props and className for styling.
 */
declare function PopoverTrigger({ ...props }: PopoverPrimitive.Trigger.Props): React.JSX.Element;
declare function PopoverContent({ className, align, alignOffset, side, sideOffset, anchor, collisionAvoidance, collisionPadding, positionerClassName, portalContainer, ...props }: PopoverPrimitive.Popup.Props & Pick<PopoverPrimitive.Positioner.Props, 'align' | 'alignOffset' | 'side' | 'sideOffset' | 'anchor' | 'collisionAvoidance' | 'collisionPadding'> & {
    /** Layout overrides for the positioner (width, min-width, z-index). */
    positionerClassName?: string;
    /**
     * Portal target. Defaults to `<body>`; point it at a dialog's content
     * element when the popover must render inside another popup to stay
     * interactive.
     */
    portalContainer?: PopoverPrimitive.Portal.Props['container'];
}): React.JSX.Element;
declare function PopoverHeader({ className, ...props }: React.ComponentProps<'div'>): React.JSX.Element;
declare function PopoverTitle({ className, ...props }: PopoverPrimitive.Title.Props): React.JSX.Element;
declare function PopoverDescription({ className, ...props }: PopoverPrimitive.Description.Props): React.JSX.Element;
export { Popover, PopoverContent, PopoverDescription, PopoverHeader, PopoverTitle, PopoverTrigger };
