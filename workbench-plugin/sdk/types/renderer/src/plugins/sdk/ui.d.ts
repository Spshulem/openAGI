/**
 * `@workbench/plugin/ui`: the design-system pieces plugins build with, so a plugin looks like
 * the rest of Workbench. Grows as plugins need more.
 */
export { Button } from '../../components/ui/button';
export { Input } from '../../components/ui/input';
export { Textarea } from '../../components/ui/textarea';
export { Switch } from '../../components/ui/switch';
export { SegmentedTabs } from '../../components/ui/segmented-tabs';
export { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog';
export { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from '../../components/ui/dropdown-menu';
export { EmptyState, PersonAvatar, StatusDot } from '../../components/bits';
export { AgentAvatar, Chip, Count, CountChip, GroupHeader, Person, StatusSquare, Tag, TicketPips } from '../../components/wb';
/** Pieces of the project's Details panel, for an `item.section`. */
export { EmptyBox, PanelSection, PropertyValue } from '../../components/wb/panel';
export { PluginChip } from '../../components/wb/labels';
export { AllRow, DetailRow } from '../../components/item/details/DetailRow';
export { SettingsGroup, SettingsRow } from './settings';
export { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
/** Markdown as the app renders it (GitHub-flavoured, safe links): `markdown`, `className`. */
export { MarkdownRenderer as Markdown } from '../../components/ui/markdown-renderer';
/**
 * Pieces of an icon rail entry, for `app.rail`: `railItem(active)` is the entry's class names,
 * `RailMark` holds its icon (with an optional `count`), and `RailLabel` the word under it.
 */
export { railItem } from '../../components/shell/rail';
export { RailLabel, RailMark } from '../../components/shell/RailItem';
