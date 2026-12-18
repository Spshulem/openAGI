import type { ToolFor } from "./ToolFor";
import type { ToolOp } from "./ToolOp";
/**
 * One tool, normalized. Which fields it has depends on `op`.
 */
export type ManifestTool = {
    /**
     * What it does, for agents: 1–1000 characters.
     */
    description: string;
    /**
     * A JSON schema (`"type": "object"`) for its input; an empty object schema when left out.
     */
    input: Record<string, unknown>;
    op: ToolOp;
    /**
     * The plugin's collection it works on (all but `set_field`).
     */
    collection?: string;
    /**
     * `query`: filters by indexed field, each `{eq|gt|gte|lt|lte: value}`.
     */
    where?: Record<string, Record<string, unknown>>;
    /**
     * `query`: `created_at`, `updated_at` or an indexed field.
     */
    order_by?: string;
    desc?: boolean;
    /**
     * `query`: 1–100 rows; 20 when left out.
     */
    limit?: number;
    /**
     * `get` and `update`: the record's id.
     */
    id?: unknown;
    /**
     * `create`: the record; `update`: what to change (merged into it).
     */
    data?: unknown;
    /**
     * `set_field`: one of the plugin's item fields, by key.
     */
    field?: string;
    /**
     * `query` and `get`: one of the plugin's item fields, by key. Each record comes back with
     * `items`, the bench's items whose value of that field is the record's id (number, title and
     * stage), as far as the session's owner can see them.
     */
    with_items?: string;
    /**
     * `set_field`: the value; null clears it.
     */
    value?: unknown;
    /**
     * Which sessions get it (ENG-11513): `agents` (the default: every agent but plugins'
     * helpers), `helpers` (only the plugin's own helper sessions, such as its reviewers) or
     * `all`.
     */
    in?: ToolFor;
    /**
     * A `handler` tool that needs the project branch published first (ENG-11532): the runner
     * publishes it through the bench's workspace (git pushes it) before the call reaches the
     * server code, which gets the result as `context.published`. A failed publish fails the
     * call. Only for `handler` tools.
     */
    publish?: boolean;
    /**
     * A `handler` tool whose server code may ask the plugin's runner code to do part of the
     * work on the session's runner (ENG-11547): it returns `{"ask_runner": args}`, the runner
     * calls the runner code's step of the same name with `args` (on the session owner's
     * runner, with their sign-ins), and calls the server code again with the step's result as
     * `context.ran`. Only for `handler` tools, and the plugin needs `entries.runner`.
     */
    runner_step?: boolean;
};
