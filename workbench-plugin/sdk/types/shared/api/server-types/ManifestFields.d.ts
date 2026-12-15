import type { ManifestField } from "./ManifestField";
/**
 * Fields a plugin adds to records (docs/plugin-system.md, "Fields"). v1: items only.
 */
export type ManifestFields = {
    /**
     * Item fields by key. Each becomes a bench field with the key `<plugin>.<key>` on the
     * benches the plugin is installed on, read as `item.fields["<plugin>.<key>"]`.
     */
    item: {
        [key in string]?: ManifestField;
    };
};
