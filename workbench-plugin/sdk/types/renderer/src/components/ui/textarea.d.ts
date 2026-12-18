import * as React from 'react';
/**
 * Multi-line counterpart to ui/input. The reference design has no textarea, so
 * this is the Input recipe adapted rather than a port: same --surface-hover fill,
 * borderless edge, two-layer focus ring, and 14px/24 type — with vertical
 * padding and `field-sizing-content` in place of a fixed field height, so the
 * box grows with its content.
 */
declare const Textarea: React.ForwardRefExoticComponent<Omit<React.DetailedHTMLProps<React.TextareaHTMLAttributes<HTMLTextAreaElement>, HTMLTextAreaElement>, "ref"> & React.RefAttributes<HTMLTextAreaElement>>;
export { Textarea };
