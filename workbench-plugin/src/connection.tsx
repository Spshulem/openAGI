import { useEffect, useState } from "react";
import { notify, useKv, useSettings } from "@workbench/plugin";
import { Button, Input, SettingsGroup, SettingsRow } from "@workbench/plugin/ui";
import { validateOpenAGIUrl } from "./client";
import type { OpenAGIConnection, PluginSettings } from "./types";

const DEFAULT_URL = "http://127.0.0.1:43210";
const DEFAULT_POLL_SEC = 15;

export function useOpenAGIConnection(): {
  connection: OpenAGIConnection;
  urlKv: ReturnType<typeof useKv<string>>;
  tokenKv: ReturnType<typeof useKv<string>>;
  defaultUrl: string;
} {
  const settings = useSettings<PluginSettings>();
  const urlKv = useKv<string>("openagi-url");
  const tokenKv = useKv<string>("openagi-token");
  const defaultUrl = (settings.openagiUrl || DEFAULT_URL).trim();
  const url = (urlKv.value || defaultUrl).trim();
  const token = (tokenKv.value || "").trim();
  const pollIntervalSec = Math.max(5, Math.min(300, Number(settings.pollIntervalSec) || DEFAULT_POLL_SEC));

  return {
    connection: { url, token, pollIntervalSec },
    urlKv,
    tokenKv,
    defaultUrl
  };
}

export function ConnectionForm({ onSaved }: { onSaved?: () => void }): React.JSX.Element {
  const { connection, urlKv, tokenKv, defaultUrl } = useOpenAGIConnection();
  const [urlInput, setUrlInput] = useState(connection.url);
  const [tokenInput, setTokenInput] = useState(connection.token);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setUrlInput(connection.url);
  }, [connection.url]);

  useEffect(() => {
    setTokenInput(connection.token);
  }, [connection.token]);

  const handleSave = async (): Promise<void> => {
    const trimmedUrl = urlInput.trim();
    const trimmedToken = tokenInput.trim();
    try {
      validateOpenAGIUrl(trimmedUrl || defaultUrl);
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Invalid OpenAGI URL.");
      return;
    }
    setSaving(true);
    try {
      if (!trimmedUrl || trimmedUrl === defaultUrl) {
        await urlKv.remove();
      } else {
        await urlKv.set(trimmedUrl);
      }
      if (!trimmedToken) {
        await tokenKv.remove();
      } else {
        await tokenKv.set(trimmedToken);
      }
      notify.success("Saved Supervisor connection.");
      onSaved?.();
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Could not save OpenAGI settings.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <label style={{ fontSize: 12, fontWeight: 500, color: "var(--fg-secondary)" }}>
          OpenAGI URL
        </label>
        <Input
          value={urlInput}
          onChange={(e) => setUrlInput(e.target.value)}
          placeholder={defaultUrl}
        />
        <span style={{ fontSize: 11, color: "var(--fg-tertiary)" }}>
          Loopback (http://127.0.0.1:43210) or your HTTPS Tailscale/hosted OpenAGI URL.
        </span>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <label style={{ fontSize: 12, fontWeight: 500, color: "var(--fg-secondary)" }}>
          Bearer Token (OPENAGI_AUTH_TOKEN)
        </label>
        <Input
          type="password"
          value={tokenInput}
          onChange={(e) => setTokenInput(e.target.value)}
          placeholder="Paste OPENAGI_AUTH_TOKEN from ~/.openagi/.env"
        />
        <span style={{ fontSize: 11, color: "var(--fg-tertiary)" }}>
          Stored privately in your personal Workbench key-value storage (never shared with teammates).
        </span>
      </div>
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
        <Button size="sm" disabled={saving} onClick={() => void handleSave()}>
          {saving ? "Saving…" : "Save connection"}
        </Button>
      </div>
    </div>
  );
}

export function OpenAGISettingsGroup(): React.JSX.Element {
  const { connection, urlKv, tokenKv, defaultUrl } = useOpenAGIConnection();
  const [urlInput, setUrlInput] = useState(connection.url);
  const [tokenInput, setTokenInput] = useState(connection.token);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setUrlInput(connection.url);
  }, [connection.url]);

  useEffect(() => {
    setTokenInput(connection.token);
  }, [connection.token]);

  const save = async (): Promise<void> => {
    const trimmedUrl = urlInput.trim();
    const trimmedToken = tokenInput.trim();
    try {
      validateOpenAGIUrl(trimmedUrl || defaultUrl);
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Invalid OpenAGI URL.");
      return;
    }
    setSaving(true);
    try {
      if (!trimmedUrl || trimmedUrl === defaultUrl) await urlKv.remove();
      else await urlKv.set(trimmedUrl);
      if (!trimmedToken) await tokenKv.remove();
      else await tokenKv.set(trimmedToken);
      notify.success("Supervisor connection updated.");
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Could not save OpenAGI settings.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsGroup label="Supervisor">
      <SettingsRow
        title="Daemon URL"
        hint="Loopback or HTTPS address for your OpenAGI server (personal override)."
      >
        <Input
          value={urlInput}
          onChange={(e) => setUrlInput(e.target.value)}
          placeholder={defaultUrl}
          style={{ width: 260 }}
        />
      </SettingsRow>
      <SettingsRow
        title="Bearer token"
        hint="OPENAGI_AUTH_TOKEN from ~/.openagi/.env. Stored privately for your account."
      >
        <Input
          type="password"
          value={tokenInput}
          onChange={(e) => setTokenInput(e.target.value)}
          placeholder="Token"
          style={{ width: 260 }}
        />
      </SettingsRow>
      <SettingsRow
        title="Save personal connection"
        hint={connection.token ? "Token configured" : "No token set yet"}
      >
        <Button size="sm" disabled={saving} onClick={() => void save()}>
          {saving ? "Saving…" : "Save"}
        </Button>
      </SettingsRow>
    </SettingsGroup>
  );
}
