import * as React from 'react';
/**
 * The canon text field: filled with
 * --surface-hover, borderless, and focused with a two-layer ring — a 1px stroke
 * in the page colour (--input-focus-stroke) separating the field from the 3px
 * halo (--input-focus-ring). Height is the 36/32 field ladder shared with
 * SelectTrigger.
 *
 * Leading/trailing icons are the caller's job: wrap in a relative container,
 * position the icon, and pass `className="pl-9"` / `"pr-10"` to make room.
 */
declare const Input: React.ForwardRefExoticComponent<Omit<React.ClassAttributes<HTMLInputElement> & React.InputHTMLAttributes<HTMLInputElement> & {
    inputSize?: 32 | 36;
}, "ref"> & React.RefAttributes<HTMLInputElement>>;
export { Input };
