import { Button as ButtonPrimitive } from '@base-ui/react/button';
import { type VariantProps } from 'class-variance-authority';
import * as React from 'react';
/**
 * Ported to the canon palette, keeping the shadcn variant and size names so
 * existing call sites render unchanged in shape.
 *
 * Structure follows one rule: VARIANT owns fill, text colour and
 * weight; SIZE owns height, radius, padding, gap, text size and icon size.
 * Geometry never lives in a variant, so padding is identical across variants of
 * the same size. SHAPE is the one exception to size owning radius: `pill`
 * rounds any size fully, for a button that sits against a strongly rounded
 * container (a chip bar, a pill-shaped field) where the size's own radius
 * reads as a mismatched corner. It defaults to the size's radius, so no
 * existing call site changes.
 *
 * Font sizes are arbitrary properties with `!`. base.css loads modern-normalize
 * UNLAYERED, and its `button { font-size: 100% }` outranks any `@layer
 * utilities` rule — `text-sm` was silently rendering every button at the
 * inherited 16px. The arbitrary-property form also avoids tailwind-merge v2
 * mistaking a bare `text-…!` for a colour and dropping it.
 *
 * NOT adopted: a third `tone` axis. It would resolve to three text-colour
 * compounds on the neutral family (expressible as variants) plus callout tones
 * bound to dedicated `--settings-*-btn-*` tokens. A third prop across every
 * call site does not pay for that.
 */
declare const buttonVariants: (props?: ({
    variant?: "link" | "default" | "transparent" | "primary" | "secondary" | "destructive" | "outline" | "ghost" | "destructive-solid" | "verb" | "verb-commit" | "verb-quiet" | null | undefined;
    size?: "icon" | "default" | "verb" | "xs" | "sm" | "lg" | "icon-xs" | "icon-sm" | "icon-lg" | null | undefined;
    shape?: "default" | "pill" | null | undefined;
} & import("class-variance-authority/types").ClassProp) | undefined) => string;
type ButtonProps = ButtonPrimitive.Props & VariantProps<typeof buttonVariants> & {
    /** Optional tooltip text. When provided, wraps the button in a Tooltip. */
    tooltip?: React.ReactNode;
};
declare const Button: React.ForwardRefExoticComponent<Omit<ButtonProps, "ref"> & React.RefAttributes<HTMLButtonElement>>;
export { Button, buttonVariants };
export type { ButtonProps };
