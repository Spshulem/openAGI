import { useCallback, useEffect, useState } from "react";
import { notify, useKv, useSettings } from "@workbench/plugin";
import { Button, Input, SettingsGroup, SettingsRow } from "@workbench/plugin/ui";
import { OpenAGIClient, validateOpenAGIUrl } from "./client";
import type { OpenAGIConnection, PluginSettings } from "./types";

const DEFAULT_URL = "http://127.0.0.1:43210";
const DEFAULT_POLL_SEC = 15;

export function useOpenAGIConnection(): {
  connection: OpenAGIConnection;
  urlKv: ReturnType<typeof useKv<string>>;
  tokenKv: ReturnType<typeof useKv<string>>;
  enabledKv: ReturnType<typeof useKv<string>>;
  disconnect: () => Promise<void>;
  defaultUrl: string;
} {
  const settings = useSettings<PluginSettings>();
  const urlKv = useKv<string>("openagi-url");
  const tokenKv = useKv<string>("openagi-token");
  const enabledKv = useKv<string>("openagi-enabled");
  const defaultUrl = (settings.openagiUrl || DEFAULT_URL).trim();
  const url = (urlKv.value || defaultUrl).trim();
  const token = (tokenKv.value || "").trim();
  const pollIntervalSec = Math.max(5, Math.min(300, Number(settings.pollIntervalSec) || DEFAULT_POLL_SEC));
  const enabled = enabledKv.value === "1" || Boolean(token) || Boolean(urlKv.value);

  const disconnect = useCallback(async (): Promise<void> => {
    await Promise.all([enabledKv.remove(), tokenKv.remove(), urlKv.remove()]);
  }, [enabledKv, tokenKv, urlKv]);

  return {
    connection: { url, token, pollIntervalSec, enabled },
    urlKv,
    tokenKv,
    enabledKv,
    disconnect,
    defaultUrl
  };
}

export function ConnectionForm({ onSaved }: { onSaved?: () => void }): React.JSX.Element {
  const { connection, urlKv, tokenKv, enabledKv, disconnect, defaultUrl } = useOpenAGIConnection();
  const [urlInput, setUrlInput] = useState(connection.url);
  const [tokenInput, setTokenInput] = useState(connection.token);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);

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
      await enabledKv.set("1");
      notify.success("Saved optional OpenAGI sync.");
      onSaved?.();
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Could not save OpenAGI settings.");
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (): Promise<void> => {
    const targetUrl = (urlInput.trim() || defaultUrl).trim();
    try {
      validateOpenAGIUrl(targetUrl);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Invalid OpenAGI URL.";
      setTestResult({ ok: false, message: msg });
      notify.error(msg);
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const probe = new OpenAGIClient({ url: targetUrl, token: tokenInput.trim() });
      const res = await probe.testConnection();
      const msg = `Connected (${res.mode} mode · ${res.threads} threads · ${res.cards} cards)`;
      setTestResult({ ok: true, message: msg });
      notify.success(msg);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not reach OpenAGI daemon.";
      setTestResult({ ok: false, message: msg });
      notify.error(msg);
    } finally {
      setTesting(false);
    }
  };

  const handleDisconnect = async (): Promise<void> => {
    setSaving(true);
    try {
      await disconnect();
      setTokenInput("");
      setTestResult(null);
      notify.success("Disconnected optional OpenAGI sync. Supervisor stays active on Local CLI.");
      onSaved?.();
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Could not disconnect OpenAGI.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <p style={{ margin: 0, fontSize: 12, color: "var(--fg-secondary)", lineHeight: 1.5 }}>
        Supervisor runs locally on Workbench&apos;s CLI runner by default. Pair an OpenAGI daemon
        only to pull cross-machine Paseo/Codex/Claude fleet cards or import existing precedents and
        contracts. For remote execution on BuildBot or another host, run{" "}
        <code>workbench-runner login &amp;&amp; workbench-runner</code> on that box.
      </p>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <label style={{ fontSize: 12, fontWeight: 500, color: "var(--fg-secondary)" }}>
          OpenAGI URL (optional)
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
      {testResult && (
        <div
          style={{
            fontSize: 11.5,
            padding: "6px 10px",
            borderRadius: 6,
            border: "1px solid var(--border)",
            color: testResult.ok ? "var(--fg-primary)" : "var(--fg-warning)",
            background: "var(--surface-hover)"
          }}
        >
          {testResult.message}
        </div>
      )}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <div style={{ display: "flex", gap: 8 }}>
          {connection.enabled && (
            <Button size="sm" variant="outline" disabled={saving || testing} onClick={() => void handleDisconnect()}>
              Disconnect
            </Button>
          )}
          <Button size="sm" variant="outline" disabled={saving || testing} onClick={() => void handleTest()}>
            {testing ? "Testing…" : "Test connection"}
          </Button>
        </div>
        <Button size="sm" disabled={saving || testing} onClick={() => void handleSave()}>
          {saving ? "Saving…" : "Connect & Save"}
        </Button>
      </div>
    </div>
  );
}

export function OpenAGISettingsGroup(): React.JSX.Element {
  const { connection, urlKv, tokenKv, enabledKv, disconnect, defaultUrl } = useOpenAGIConnection();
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
      await enabledKv.set("1");
      notify.success("OpenAGI fleet sync updated.");
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Could not save OpenAGI settings.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsGroup label="Supervisor · Optional OpenAGI Fleet Sync">
      <SettingsRow
        title="Daemon URL"
        hint="Supervisor uses Workbench's local CLI runner automatically. Optionally pair an OpenAGI server for external fleet sync."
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
          placeholder="Optional token"
          style={{ width: 260 }}
        />
      </SettingsRow>
      <SettingsRow
        title="Optional fleet sync"
        hint={
          connection.enabled
            ? connection.token
              ? "OpenAGI sync enabled (token configured)"
              : "OpenAGI sync enabled"
            : "Local CLI mode (no OpenAGI daemon paired)"
        }
      >
        <div style={{ display: "flex", gap: 8 }}>
          {connection.enabled && (
            <Button
              size="sm"
              variant="outline"
              disabled={saving}
              onClick={() => void disconnect().then(() => notify.success("Disconnected OpenAGI."))}
            >
              Disconnect
            </Button>
          )}
          <Button size="sm" disabled={saving} onClick={() => void save()}>
            {saving ? "Saving…" : "Save"}
          </Button>
        </div>
      </SettingsRow>
    </SettingsGroup>
  );
}
