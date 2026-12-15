import { Switch as SwitchPrimitive } from '@base-ui/react/switch';
import type React from 'react';
declare function Switch({ className, size, children, ...props }: SwitchPrimitive.Root.Props & {
    size?: 'sm' | 'default';
    children?: React.ReactNode;
}): React.JSX.Element;
export { Switch };
