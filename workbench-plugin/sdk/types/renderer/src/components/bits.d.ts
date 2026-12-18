import type { AgentIcon } from '../../../shared/packs';
import type { Profile, SessionStatus } from '../../../shared/types';
export declare function PersonAvatar({ person, size, className }: {
    person?: Pick<Profile, 'initials' | 'avatar_url' | 'name'> | null;
    size?: 'xs' | 'sm' | 'md';
    className?: string;
}): React.JSX.Element;
export declare function AgentMark({ icon, size }: {
    icon: AgentIcon;
    size?: 'xs' | 'sm' | 'md';
}): React.JSX.Element;
export declare function StatusDot({ status }: {
    status: SessionStatus;
}): React.JSX.Element;
export declare function EmptyState({ title, children }: {
    title: string;
    children?: React.ReactNode;
}): React.JSX.Element;
/** A person's avatar with an online dot: green when active, gray when away. */
export declare function PresenceAvatar({ person, active, size, title }: {
    person?: Pick<Profile, 'initials' | 'avatar_url' | 'name'> | null;
    active: boolean;
    size?: 'xs' | 'sm' | 'md';
    title?: string;
}): React.JSX.Element;
/** Overlapping avatars of the people here now, e.g. in a header. */
export declare function PresenceStack({ here, people, max, label }: {
    here: {
        user_id: string;
        active: boolean;
    }[];
    people: Map<string, Profile>;
    max?: number;
    label?: (name: string, active: boolean) => string;
}): React.JSX.Element | null;
