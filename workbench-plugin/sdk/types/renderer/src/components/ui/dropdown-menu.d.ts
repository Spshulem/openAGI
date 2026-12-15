import { Menu as MenuPrimitive } from '@base-ui/react/menu';
import type { VariantProps } from 'class-variance-authority';
import * as React from 'react';
import { buttonVariants } from './button';
declare function DropdownMenu({ ...props }: MenuPrimitive.Root.Props): React.JSX.Element;
declare function DropdownMenuPortal({ ...props }: MenuPrimitive.Portal.Props): React.JSX.Element;
/**
 * DropdownMenuTrigger - Renders as a <button> element by default
 *
 * ⚠️ IMPORTANT: Do NOT wrap this in another button or use asChild with a button!
 * This will cause "button cannot appear as a descendant of button" errors.
 *
 * ✅ CORRECT USAGE (with Button styling):
 * <DropdownMenuTrigger variant="outline" size="sm">
 *   <Icon /> Content here
 * </DropdownMenuTrigger>
 *
 * ✅ CORRECT USAGE (custom className):
 * <DropdownMenuTrigger className="...">
 *   <Icon /> Content here
 * </DropdownMenuTrigger>
 *
 * ❌ INCORRECT USAGE:
 * <DropdownMenuTrigger asChild>
 *   <Button>...</Button>  // Creates nested buttons!
 * </DropdownMenuTrigger>
 */
declare function DropdownMenuTrigger({ asChild, render, className, variant, size, children, ...props }: MenuPrimitive.Trigger.Props & VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
}): React.JSX.Element;
declare function DropdownMenuContent({ align, alignOffset, side, sideOffset, className, ...props }: MenuPrimitive.Popup.Props & Pick<MenuPrimitive.Positioner.Props, 'align' | 'alignOffset' | 'side' | 'sideOffset'>): React.JSX.Element;
declare function DropdownMenuGroup({ ...props }: MenuPrimitive.Group.Props): React.JSX.Element;
declare function DropdownMenuLabel({ className, inset, ...props }: MenuPrimitive.GroupLabel.Props & {
    inset?: boolean;
}): React.JSX.Element;
declare function DropdownMenuItem({ className, inset, variant, ...props }: MenuPrimitive.Item.Props & {
    inset?: boolean;
    variant?: 'default' | 'destructive';
}): React.JSX.Element;
declare function DropdownMenuSub({ ...props }: MenuPrimitive.SubmenuRoot.Props): React.JSX.Element;
declare function DropdownMenuSubTrigger({ className, inset, children, ...props }: MenuPrimitive.SubmenuTrigger.Props & {
    inset?: boolean;
}): React.JSX.Element;
declare function DropdownMenuSubContent({ align, alignOffset, side, sideOffset, className, ...props }: React.ComponentProps<typeof DropdownMenuContent>): React.JSX.Element;
declare function DropdownMenuCheckboxItem({ className, children, checked, ...props }: MenuPrimitive.CheckboxItem.Props): React.JSX.Element;
declare function DropdownMenuRadioGroup({ ...props }: MenuPrimitive.RadioGroup.Props): React.JSX.Element;
declare function DropdownMenuRadioItem({ className, children, ...props }: MenuPrimitive.RadioItem.Props): React.JSX.Element;
declare function DropdownMenuSeparator({ className, ...props }: MenuPrimitive.Separator.Props): React.JSX.Element;
declare function DropdownMenuShortcut({ className, ...props }: React.ComponentProps<'span'>): React.JSX.Element;
export { DropdownMenu, DropdownMenuPortal, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuGroup, DropdownMenuLabel, DropdownMenuItem, DropdownMenuCheckboxItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuSubContent };
