// Clean CDP Browser Engine + deterministic pure-Node HTTP Browser Driver.
//
// Zero new npm dependencies: uses Node 22 built-ins (child_process, fs, path,
// crypto, fetch) and existing `ws` package for CDP JSON-RPC when driving real
// local Chromium/Chrome/Edge (--remote-debugging-port=0) or attaching to a
// self-hosted Steel CDP endpoint.
//
// Also provides `HttpBrowserDriver`, a deterministic, zero-binary browser driver
// that executes real HTTP requests against local preview/demo apps with isolated
// cookie jars (in-memory for ephemeral_qa, disk-persisted in userDataDir for
// owner_authorized profiles), HTML form/link parsing, and screencast frames.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { DIR_MODE, FILE_MODE, ensureDir, readJsonFile, writeJsonAtomic } from "../../file-utils.js";

// Valid 1x1 transparent PNG used for deterministic synthetic frames/screenshots.
const MINIMAL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

// Patterns blocked in agent-mode evaluate() to guarantee raw cookies and storage
// can never be exfiltrated via JS evaluation.
const BLOCKED_EVAL_PATTERNS = [
  /\bdocument\s*\.\s*cookie\b/i,
  /\bdocument\s*\[\s*['"`]cookie['"`]\s*\]/i,
  /\blocalStorage\b/i,
  /\bsessionStorage\b/i,
  /\bindexedDB\b/i,
  /\bcookieStore\b/i,
  /\bstorageState\b/i,
  /\bnavigator\s*\.\s*credentials\b/i,
  /\bchrome\s*\.\s*cookies\b/i,
  /\bNetwork\.getCookies\b/i,
  /\bStorage\.getCookies\b/i
];

export class BrowserEngineError extends Error {
  constructor(code, message, { status = 500 } = {}) {
    super(message);
    this.name = "BrowserEngineError";
    this.code = code;
    this.status = status;
  }
}

export function assertAgentExpressionSafe(expression) {
  const expr = String(expression ?? "");
  for (const re of BLOCKED_EVAL_PATTERNS) {
    if (re.test(expr)) {
      throw new BrowserEngineError(
        "credential_read_blocked",
        "Reading browser cookies or raw storage via agent evaluation is blocked by policy.",
        { status: 403 }
      );
    }
  }
}

export function findLocalChromiumBinary(env = process.env) {
  const envCandidates = [
    env.OPENAGI_BROWSER_PATH,
    env.CHROME_PATH,
    env.CHROMIUM_PATH,
    env.EDGE_PATH
  ].filter(Boolean);
  for (const candidate of envCandidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  const platformCandidates = process.platform === "darwin"
    ? [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
      ]
    : process.platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
        ]
      : [
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
          "/usr/bin/google-chrome",
          "/usr/bin/google-chrome-stable",
          "/usr/bin/microsoft-edge"
        ];
  for (const candidate of platformCandidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  const playwrightBinary = findPlaywrightChromiumBinary(env);
  if (playwrightBinary) return playwrightBinary;
  return null;
}

function findPlaywrightChromiumBinary(env = process.env) {
  const roots = [];
  if (typeof env.PLAYWRIGHT_BROWSERS_PATH === "string" && env.PLAYWRIGHT_BROWSERS_PATH.trim() && env.PLAYWRIGHT_BROWSERS_PATH.trim() !== "0") {
    roots.push(env.PLAYWRIGHT_BROWSERS_PATH.trim());
  }
  const home = env.HOME || os.homedir();
  if (home) {
    roots.push(path.join(home, ".cache", "ms-playwright"));
    if (process.platform === "darwin") {
      roots.push(path.join(home, "Library", "Caches", "ms-playwright"));
    }
  }
  const extractRev = (name) => {
    const m = /-(\d+)$/.exec(name);
    return m ? Number(m[1]) : 0;
  };
  for (const root of roots) {
    let entries;
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
    const fullChromium = dirs.filter((d) => /^chromium-\d+/.test(d)).sort((a, b) => extractRev(b) - extractRev(a));
    for (const dir of fullChromium) {
      const subCandidates = [
        path.join(root, dir, "chrome-linux64", "chrome"),
        path.join(root, dir, "chrome-linux", "chrome"),
        path.join(root, dir, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
        path.join(root, dir, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
        path.join(root, dir, "chrome-win", "chrome.exe")
      ];
      for (const candidate of subCandidates) {
        if (fs.existsSync(candidate)) return candidate;
      }
    }
    const headlessShells = dirs.filter((d) => /^chromium_headless_shell-\d+/.test(d)).sort((a, b) => extractRev(b) - extractRev(a));
    for (const dir of headlessShells) {
      const subCandidates = [
        path.join(root, dir, "chrome-headless-shell-linux64", "chrome-headless-shell"),
        path.join(root, dir, "chrome-linux", "headless_shell"),
        path.join(root, dir, "chrome-headless-shell-mac-arm64", "chrome-headless-shell"),
        path.join(root, dir, "chrome-headless-shell-mac-x64", "chrome-headless-shell"),
        path.join(root, dir, "chrome-headless-shell-win64", "chrome-headless-shell.exe")
      ];
      for (const candidate of subCandidates) {
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

// Low-level CDP JSON-RPC client over WebSocket.
export class CdpProtocolClient {
  constructor(wsUrl, { wsFactory = (url) => new WebSocket(url) } = {}) {
    this.wsUrl = wsUrl;
    this.wsFactory = wsFactory;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
  }

  async connect(timeoutMs = 10_000) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    this.ws = this.wsFactory(this.wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new BrowserEngineError("cdp_connect_timeout", "Timed out connecting to CDP endpoint.", { status: 504 })), timeoutMs);
      timer.unref?.();
      this.ws.once("open", () => { clearTimeout(timer); resolve(); });
      this.ws.once("error", (err) => { clearTimeout(timer); reject(err); });
    });
    this.ws.on("message", (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) reject(new BrowserEngineError("cdp_error", msg.error.message || "CDP error", { status: 502 }));
        else resolve(msg.result ?? {});
        return;
      }
      if (msg.method) {
        const handlers = this.listeners.get(msg.method);
        if (handlers) {
          for (const fn of handlers) {
            try { fn(msg.params ?? {}, msg.sessionId ?? null); } catch { /* ignore */ }
          }
        }
      }
    });
    this.ws.on("close", () => {
      this.closed = true;
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new BrowserEngineError("cdp_closed", "CDP connection closed.", { status: 502 }));
      }
      this.pending.clear();
    });
  }

  on(method, handler) {
    let set = this.listeners.get(method);
    if (!set) { set = new Set(); this.listeners.set(method, set); }
    set.add(handler);
    return () => set.delete(handler);
  }

  send(method, params = {}, { sessionId = null, timeoutMs = 15_000 } = {}) {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new BrowserEngineError("cdp_not_connected", "CDP socket is not open.", { status: 502 }));
    }
    const id = this.nextId++;
    const payload = { id, method, params, ...(sessionId ? { sessionId } : {}) };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BrowserEngineError("cdp_timeout", `CDP command ${method} timed out.`, { status: 504 }));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify(payload));
    });
  }

  async close() {
    this.closed = true;
    try { this.ws?.close?.(); } catch { /* ignore */ }
  }
}

// Wraps a live CdpProtocolClient + attached target session into the unified BrowserPage interface.
export function createCdpPageHandle({
  client,
  cdpSessionId,
  targetId = null,
  childProcess = null,
  userDataDir = null,
  viewport = { width: 1280, height: 800 },
  onCloseCleanup = null
}) {
  const consoleLogs = [];
  const networkLogs = [];
  let closed = false;
  let currentUrl = "about:blank";
  let currentTitle = "";
  let screencastOff = null;

  const offConsole = client.on("Runtime.consoleAPICalled", (params, sid) => {
    if (cdpSessionId && sid !== cdpSessionId) return;
    consoleLogs.push({
      ts: new Date().toISOString(),
      level: params.type ?? "log",
      text: (params.args ?? []).map((a) => String(a.value ?? a.description ?? "")).join(" ").slice(0, 500)
    });
    if (consoleLogs.length > 200) consoleLogs.shift();
  });

  const cdpSend = (method, params = {}) => client.send(method, params, { sessionId: cdpSessionId });
  let pendingLocalStorage = {};
  let bootstrapMarkerPath = null;
  let bootstrapState = { version: 1, cookiesBootstrapped: false, localStorageOrigins: [] };
  const persistBootstrapState = () => {
    if (!bootstrapMarkerPath) return;
    writeJsonAtomic(bootstrapMarkerPath, bootstrapState, FILE_MODE);
  };
  const storageSeedMarker = (origin) => `__openagi_profile_state_seeded_v1:${origin}`;
  const seedLocalStorageForCurrentDocument = async () => {
    if (!Object.keys(pendingLocalStorage).length) return false;
    let origin = null;
    try {
      const response = await cdpSend("Runtime.evaluate", { expression: "location.origin", returnByValue: true });
      origin = String(response?.result?.value ?? "").trim().toLowerCase() || null;
    } catch { return false; }
    if (!origin || bootstrapState.localStorageOrigins.includes(origin) || !pendingLocalStorage[origin]) return false;
    const values = JSON.stringify(pendingLocalStorage[origin]);
    const marker = JSON.stringify(storageSeedMarker(origin));
    try {
      const response = await cdpSend("Runtime.evaluate", {
        expression: `(() => { try { if (sessionStorage.getItem(${marker}) === "1") return "already"; for (const [key, value] of Object.entries(${values})) localStorage.setItem(key, String(value ?? "")); sessionStorage.setItem(${marker}, "1"); return "seeded"; } catch { return false; } })()`,
        returnByValue: true
      });
      if (response?.result?.value !== "seeded" && response?.result?.value !== "already") return false;
      bootstrapState.localStorageOrigins = [...new Set([...bootstrapState.localStorageOrigins, origin])];
      persistBootstrapState();
      return true;
    } catch { return false; }
  };
  const normalizeAllowedOrigins = (allowedOrigins) => [...new Set((Array.isArray(allowedOrigins) ? allowedOrigins : [])
    .map((value) => {
      try { return new URL(String(value)).origin.toLowerCase(); } catch { return null; }
    })
    .filter(Boolean))];
  const cookieMatchesOrigin = (cookie, origin) => {
    let parsed;
    try { parsed = new URL(origin); } catch { return false; }
    const rawDomain = String(cookie?.domain ?? "").trim().toLowerCase();
    const domainCookie = rawDomain.startsWith(".");
    const domain = rawDomain.replace(/^\./, "");
    const host = parsed.hostname.toLowerCase();
    if (!domain || (domainCookie ? !(host === domain || host.endsWith(`.${domain}`)) : host !== domain)) return false;
    return !cookie.secure || parsed.protocol === "https:";
  };
  const elementLookup = ({ selector = null, name = null } = {}) => {
    const selectorLiteral = JSON.stringify(typeof selector === "string" && selector.trim() ? selector.trim() : null);
    const nameLiteral = JSON.stringify(typeof name === "string" && name.trim() ? name.trim() : null);
    return `(() => {
      const selector = ${selectorLiteral};
      const name = ${nameLiteral};
      if (selector) return document.querySelector(selector);
      if (!name) return document.activeElement && document.activeElement !== document.body ? document.activeElement : null;
      return Array.from(document.querySelectorAll(${JSON.stringify('input, textarea, select, [contenteditable="true"]')}))
        .find((candidate) => candidate.name === name || candidate.id === name) || null;
    })()`;
  };

  return {
    engineKind: "cdp",
    userDataDir,
    async navigate(url) {
      await cdpSend("Page.navigate", { url: String(url) });
      currentUrl = String(url);
      try {
        const evalRes = await cdpSend("Runtime.evaluate", {
          expression: "JSON.stringify({ url: location.href, title: document.title })",
          returnByValue: true
        });
        const parsed = JSON.parse(evalRes?.result?.value ?? "{}");
        if (parsed.url) currentUrl = parsed.url;
        if (typeof parsed.title === "string") currentTitle = parsed.title;
      } catch { /* best-effort */ }
      await seedLocalStorageForCurrentDocument();
      return { url: currentUrl, title: currentTitle, status: 200 };
    },
    async snapshot() {
      const evalRes = await cdpSend("Runtime.evaluate", {
        expression: `JSON.stringify({
          url: location.href,
          title: document.title,
          text: (document.body?.innerText || "").slice(0, 8000)
        })`,
        returnByValue: true
      });
      const parsed = JSON.parse(evalRes?.result?.value ?? "{}");
      currentUrl = parsed.url || currentUrl;
      currentTitle = parsed.title || currentTitle;
      return { url: currentUrl, title: currentTitle, text: parsed.text || "", elements: [] };
    },
    async screenshot() {
      const res = await cdpSend("Page.captureScreenshot", { format: "png" });
      return {
        mimeType: "image/png",
        dataBase64: res.data || MINIMAL_PNG_BASE64,
        width: viewport.width,
        height: viewport.height
      };
    },
    async click({ x = 10, y = 10, selector = null } = {}) {
      if (selector) {
        const safeSel = JSON.stringify(String(selector));
        const result = await cdpSend("Runtime.evaluate", {
          expression: `(() => { const el = document.querySelector(${safeSel}); if (el) el.click(); return Boolean(el); })()`,
          returnByValue: true
        });
        if (result?.result?.value !== true) {
          throw new BrowserEngineError("element_not_found", "The requested browser element was not found.", { status: 400 });
        }
      } else {
        await cdpSend("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
        await cdpSend("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
      }
      return { ok: true, url: currentUrl, title: currentTitle };
    },
    async touch({ type = "tap", x = 10, y = 10 } = {}) {
      if (type === "tap") {
        await cdpSend("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
        await cdpSend("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } else {
        await cdpSend("Input.dispatchTouchEvent", { type, touchPoints: [{ x, y }] });
      }
      return { ok: true };
    },
    async type({ selector = null, name = null, text = "" } = {}) {
      const focus = await cdpSend("Runtime.evaluate", {
        expression: `(() => { const el = ${elementLookup({ selector, name })}; if (!el) return false; el.focus(); return true; })()`,
        returnByValue: true
      });
      if (focus?.result?.value !== true) {
        throw new BrowserEngineError("element_not_found", "The requested browser input was not found.", { status: 400 });
      }
      await cdpSend("Input.insertText", { text: String(text) });
      return { ok: true };
    },
    async fill({ selector = null, name = null, value = "" } = {}) {
      const safeVal = JSON.stringify(String(value));
      const result = await cdpSend("Runtime.evaluate", {
        expression: `(() => {
          const el = ${elementLookup({ selector, name })};
          if (!el) return false;
          el.focus();
          if (el.isContentEditable) el.textContent = ${safeVal};
          else {
            const proto = el instanceof HTMLTextAreaElement
              ? HTMLTextAreaElement.prototype
              : (el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype);
            const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
            if (setter) setter.call(el, ${safeVal}); else el.value = ${safeVal};
          }
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return true;
        })()`,
        returnByValue: true
      });
      if (result?.result?.value !== true) {
        throw new BrowserEngineError("element_not_found", "The requested browser input was not found.", { status: 400 });
      }
      return { ok: true };
    },
    async pressKey({ key = "Enter" } = {}) {
      await cdpSend("Input.dispatchKeyEvent", { type: "keyDown", key: String(key) });
      await cdpSend("Input.dispatchKeyEvent", { type: "keyUp", key: String(key) });
      return { ok: true };
    },
    async scroll({ x = 0, y = 0, deltaX = 0, deltaY = 0 } = {}) {
      await cdpSend("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY });
      return { ok: true };
    },
    async evaluate({ expression = "", mode = "agent" } = {}) {
      if (mode === "agent") assertAgentExpressionSafe(expression);
      const res = await cdpSend("Runtime.evaluate", { expression: String(expression), returnByValue: true });
      return { value: res?.result?.value ?? null };
    },
    async upload({ selector = "input[type=file]", filePaths = [], files = [] } = {}) {
      const requested = Array.isArray(filePaths) && filePaths.length > 0 ? filePaths : files;
      if (!Array.isArray(requested) || requested.length === 0) {
        throw new BrowserEngineError("upload_files_required", "Browser upload requires at least one local file.", { status: 400 });
      }
      const resolvedFiles = requested.map((raw) => {
        if (typeof raw !== "string" || !raw.trim()) {
          throw new BrowserEngineError("upload_file_invalid", "Browser upload file paths must be non-empty strings.", { status: 400 });
        }
        const filePath = path.resolve(raw.trim());
        try {
          if (!fs.statSync(filePath).isFile()) throw new Error("not a file");
        } catch {
          throw new BrowserEngineError("upload_file_unavailable", "One or more browser upload files are unavailable.", { status: 400 });
        }
        return filePath;
      });

      await cdpSend("DOM.enable");
      const document = await cdpSend("DOM.getDocument", { depth: 0 });
      const rootNodeId = document?.root?.nodeId;
      if (!rootNodeId) throw new BrowserEngineError("upload_document_unavailable", "The browser document was unavailable for upload.", { status: 502 });
      const target = await cdpSend("DOM.querySelector", { nodeId: rootNodeId, selector: String(selector || "input[type=file]") });
      if (!target?.nodeId) throw new BrowserEngineError("upload_target_not_found", "The browser file input was not found.", { status: 400 });
      await cdpSend("DOM.setFileInputFiles", { nodeId: target.nodeId, files: resolvedFiles });
      return { ok: true, fileCount: resolvedFiles.length };
    },
    async logs() {
      return { console: [...consoleLogs], network: [...networkLogs] };
    },
    async getState() {
      let origin = null;
      try { origin = new URL(currentUrl).origin; } catch { origin = null; }
      return { url: currentUrl, title: currentTitle, origin };
    },
    async startScreencast(onFrame) {
      if (screencastOff) screencastOff();
      screencastOff = client.on("Page.screencastFrame", async (params, sid) => {
        if (cdpSessionId && sid !== cdpSessionId) return;
        try {
          await cdpSend("Page.screencastFrameAck", { sessionId: params.sessionId });
        } catch { /* ignore */ }
        onFrame?.({
          mimeType: "image/jpeg",
          dataBase64: params.data,
          width: params.metadata?.deviceWidth ?? viewport.width,
          height: params.metadata?.deviceHeight ?? viewport.height,
          ts: Date.now()
        });
      });
      await cdpSend("Page.startScreencast", { format: "jpeg", quality: 70, maxWidth: viewport.width, maxHeight: viewport.height });
    },
    async stopScreencast() {
      if (screencastOff) { screencastOff(); screencastOff = null; }
      try { await cdpSend("Page.stopScreencast", {}); } catch { /* ignore */ }
    },
    // Export only scoped authentication state. Chromium's profile database is
    // not safe to copy while the browser is running and would retain cookies
    // for origins outside the profile's declared scope.
    async exportStateTo(targetUserDataDir, { allowedOrigins = null } = {}) {
      const target = targetUserDataDir ? path.resolve(targetUserDataDir) : null;
      if (!target) {
        throw new BrowserEngineError("browser_state_unavailable", "The target Chromium profile directory is unavailable.", { status: 503 });
      }
      ensureDir(target, DIR_MODE);
      const origins = normalizeAllowedOrigins(allowedOrigins);
      let cookies = [];
      try {
        await cdpSend("Network.enable");
        const response = await cdpSend("Network.getAllCookies");
        cookies = (Array.isArray(response?.cookies) ? response.cookies : [])
          .filter((cookie) => origins.some((origin) => cookieMatchesOrigin(cookie, origin)));
      } catch {
        // A browser that cannot expose its cookie store must not claim a
        // persistent profile was saved successfully.
        throw new BrowserEngineError("browser_state_unavailable", "Chromium authentication state could not be read.", { status: 503 });
      }

      const localStorage = {};
      let documentOrigin = null;
      try {
        const response = await cdpSend("Runtime.evaluate", {
          expression: "location.origin",
          returnByValue: true
        });
        documentOrigin = String(response?.result?.value ?? "").trim().toLowerCase() || null;
      } catch { /* about:blank or a page that is not ready */ }
      if (documentOrigin && origins.includes(documentOrigin)) {
        try {
          const response = await cdpSend("Runtime.evaluate", {
            expression: "JSON.stringify(Object.fromEntries(Object.keys(localStorage).map((key) => [key, localStorage.getItem(key)])))",
            returnByValue: true
          });
          const parsed = JSON.parse(response?.result?.value ?? "{}");
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) localStorage[documentOrigin] = parsed;
        } catch { /* Some pages deny localStorage; cookies remain exportable. */ }
      }

      writeJsonAtomic(path.join(target, "browser-state.json"), {
        version: 1,
        cookies,
        localStorage
      }, FILE_MODE);
      try { fs.rmSync(path.join(target, ".openagi-browser-state-bootstrapped"), { force: true }); } catch { /* best-effort */ }
      return { exportedOrigins: origins, exportedCookies: cookies.length };
    },
    // Restore the scoped state before the first navigation so a saved profile
    // opens already authenticated on its allowed origins.
    async importStateFrom(sourceUserDataDir) {
      if (!sourceUserDataDir) return { restoredCookies: 0, restoredOrigins: [] };
      bootstrapMarkerPath = path.join(sourceUserDataDir, ".openagi-browser-state-bootstrapped");
      const persistedMarker = readJsonFile(bootstrapMarkerPath, null);
      if (persistedMarker && typeof persistedMarker === "object") {
        bootstrapState = {
          version: 1,
          cookiesBootstrapped: persistedMarker.cookiesBootstrapped === true,
          localStorageOrigins: Array.isArray(persistedMarker.localStorageOrigins) ? persistedMarker.localStorageOrigins : []
        };
      }
      const state = readJsonFile(path.join(sourceUserDataDir, "browser-state.json"), null);
      let cookies = state && typeof state === "object" && Array.isArray(state.cookies) ? state.cookies : [];
      if (!state || typeof state !== "object") {
        const legacy = readJsonFile(path.join(sourceUserDataDir, "cookies.json"), null);
        if (legacy && typeof legacy === "object") {
          cookies = Object.entries(legacy).flatMap(([origin, jar]) => {
            try { new URL(origin); } catch { return []; }
            if (!jar || typeof jar !== "object") return [];
            return Object.entries(jar)
              .filter(([name, value]) => String(name).trim() && value !== undefined && value !== null)
              .map(([name, value]) => ({ name: String(name), value: String(value), url: origin }));
          });
        }
      }
      let restoredCookies = 0;
      if (cookies.length && !bootstrapState.cookiesBootstrapped) {
        await cdpSend("Network.enable");
        await cdpSend("Network.setCookies", { cookies });
        bootstrapState.cookiesBootstrapped = true;
        persistBootstrapState();
        restoredCookies = cookies.length;
      }
      const localStorage = state && typeof state === "object" && state.localStorage && typeof state.localStorage === "object"
        ? state.localStorage
        : {};
      pendingLocalStorage = localStorage;
      const pendingOrigins = Object.fromEntries(Object.entries(localStorage)
        .filter(([origin]) => !bootstrapState.localStorageOrigins.includes(String(origin).toLowerCase())));
      if (Object.keys(pendingOrigins).length) {
        const serialized = JSON.stringify(pendingOrigins);
        await cdpSend("Page.addScriptToEvaluateOnNewDocument", {
          source: `(() => { const state = ${serialized}; const origin = String(location.origin || "").trim().toLowerCase(); const values = state[origin]; if (!values) return; try { const marker = ${JSON.stringify("__openagi_profile_state_seeded_v1:")} + origin; if (sessionStorage.getItem(marker) === "1") return; for (const [key, value] of Object.entries(values)) localStorage.setItem(key, String(value ?? "")); sessionStorage.setItem(marker, "1"); } catch {} })();`
        });
      }
      if (!Object.keys(localStorage).length) persistBootstrapState();
      return { restoredCookies, restoredOrigins: Object.keys(localStorage) };
    },
    async close() {
      if (closed) return;
      closed = true;
      offConsole?.();
      if (screencastOff) { screencastOff(); screencastOff = null; }
      try {
        if (targetId) await client.send("Target.closeTarget", { targetId });
      } catch { /* ignore */ }
      await client.close();
      if (childProcess) {
        try { childProcess.kill("SIGTERM"); } catch { /* ignore */ }
      }
      await onCloseCleanup?.();
    }
  };
}

// Helper for HttpBrowserDriver: parse Set-Cookie headers & maintain origin-keyed jar.
function parseSetCookieHeaders(headers) {
  if (!headers) return [];
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const single = headers.get?.("set-cookie");
  return single ? [single] : [];
}

function extractTitle(html) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(html ?? ""));
  return m ? m[1].replace(/\s+/g, " ").trim() : "";
}

function stripHtmlToText(html) {
  return String(html ?? "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseFormInfo(html) {
  const formMatch = /<form([^>]*)>([\s\S]*?)<\/form>/i.exec(String(html ?? ""));
  if (!formMatch) return null;
  const attrs = formMatch[1];
  const inner = formMatch[2];
  const actionMatch = /action\s*=\s*["']([^"']+)["']/i.exec(attrs);
  const methodMatch = /method\s*=\s*["']([^"']+)["']/i.exec(attrs);
  const inputs = [];
  const inputRe = /<input([^>]*)>/gi;
  let m;
  while ((m = inputRe.exec(inner)) !== null) {
    const a = m[1];
    const name = (/name\s*=\s*["']([^"']+)["']/i.exec(a) ?? [])[1] ?? null;
    const id = (/id\s*=\s*["']([^"']+)["']/i.exec(a) ?? [])[1] ?? null;
    const type = ((/type\s*=\s*["']([^"']+)["']/i.exec(a) ?? [])[1] ?? "text").toLowerCase();
    const value = (/value\s*=\s*["']([^"']*)["']/i.exec(a) ?? [])[1] ?? "";
    if (name || id) inputs.push({ name, id, type, value });
  }
  return {
    action: actionMatch ? actionMatch[1] : "",
    method: (methodMatch ? methodMatch[1] : "GET").toUpperCase(),
    inputs
  };
}

// Pure-Node HTTP + Cookie-Jar Browser Driver.
// Executes real HTTP requests against local dev/demo apps so acceptance tests
// verify real login cookies, MFA, persistent profile directories on disk,
// ephemeral zero-cookie isolation, and instant wipe on logout without requiring
// a Chromium binary in CI.
export class HttpBrowserDriver {
  constructor({ fetchImpl = globalThis.fetch } = {}) {
    this.fetchImpl = fetchImpl;
  }

  async launchSession({
    sessionId,
    kind = "ephemeral_qa",
    userDataDir = null,
    initialUrl = null,
    viewport = { width: 1280, height: 800 }
  } = {}) {
    const persistent = kind === "owner_authorized" && Boolean(userDataDir);
    const cookieFilePath = persistent ? path.join(userDataDir, "cookies.json") : null;
    let cookiesByOrigin = new Map();

    const loadCookies = () => {
      if (!cookieFilePath) return;
      const saved = readJsonFile(cookieFilePath, null);
      if (saved && typeof saved === "object") {
        cookiesByOrigin = new Map(
          Object.entries(saved).map(([origin, map]) => [origin, new Map(Object.entries(map ?? {}))])
        );
      }
    };

    const saveCookies = () => {
      if (!cookieFilePath) return;
      ensureDir(path.dirname(cookieFilePath), DIR_MODE);
      const plain = {};
      for (const [origin, jar] of cookiesByOrigin.entries()) {
        plain[origin] = Object.fromEntries(jar.entries());
      }
      writeJsonAtomic(cookieFilePath, plain, FILE_MODE);
    };

    if (persistent) loadCookies();

    let currentUrl = "about:blank";
    let currentTitle = "";
    let currentHtml = "";
    let currentStatus = 200;
    let formValues = new Map();
    let closed = false;
    const consoleLogs = [];
    const networkLogs = [];
    const screencastListeners = new Set();

    const emitFrame = () => {
      const frame = {
        mimeType: "image/png",
        dataBase64: MINIMAL_PNG_BASE64,
        width: viewport.width,
        height: viewport.height,
        url: currentUrl,
        title: currentTitle,
        ts: Date.now()
      };
      for (const fn of screencastListeners) {
        try { fn(frame); } catch { /* ignore */ }
      }
    };

    const cookieHeaderFor = (origin) => {
      const jar = cookiesByOrigin.get(origin);
      if (!jar || jar.size === 0) return "";
      return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    };

    const storeSetCookies = (origin, headers) => {
      const setCookies = parseSetCookieHeaders(headers);
      if (!setCookies.length) return;
      let jar = cookiesByOrigin.get(origin);
      if (!jar) { jar = new Map(); cookiesByOrigin.set(origin, jar); }
      for (const raw of setCookies) {
        const pair = String(raw).split(";")[0];
        const eq = pair.indexOf("=");
        if (eq <= 0) continue;
        const name = pair.slice(0, eq).trim();
        const val = pair.slice(eq + 1).trim();
        if (val === "" || /max-age=0/i.test(raw)) jar.delete(name);
        else jar.set(name, val);
      }
      saveCookies();
    };

    const doFetch = async (targetUrl, { method = "GET", body = null, contentType = null, redirects = 0 } = {}) => {
      if (closed) throw new BrowserEngineError("session_closed", "Browser session is closed.", { status: 410 });
      const parsed = new URL(targetUrl);
      const headers = {};
      const cookieHdr = cookieHeaderFor(parsed.origin);
      if (cookieHdr) headers.cookie = cookieHdr;
      if (contentType) headers["content-type"] = contentType;
      const response = await this.fetchImpl(parsed.href, {
        method,
        headers,
        body,
        redirect: "manual"
      });
      storeSetCookies(parsed.origin, response.headers);
      networkLogs.push({
        ts: new Date().toISOString(),
        method,
        origin: parsed.origin,
        pathname: parsed.pathname,
        status: response.status
      });
      if (networkLogs.length > 200) networkLogs.shift();

      if ([301, 302, 303, 307, 308].includes(response.status) && redirects < 5) {
        const loc = response.headers.get("location");
        if (loc) {
          const nextUrl = new URL(loc, parsed).href;
          return doFetch(nextUrl, { method: "GET", redirects: redirects + 1 });
        }
      }
      currentUrl = parsed.href;
      currentStatus = response.status;
      currentHtml = await response.text();
      currentTitle = extractTitle(currentHtml);
      formValues = new Map();
      const form = parseFormInfo(currentHtml);
      if (form) {
        for (const inp of form.inputs) {
          if (inp.name && inp.value) formValues.set(inp.name, inp.value);
        }
      }
      emitFrame();
      return { url: currentUrl, title: currentTitle, status: currentStatus };
    };

    const submitActiveForm = async () => {
      const form = parseFormInfo(currentHtml);
      if (!form) return { ok: true, url: currentUrl, title: currentTitle };
      const actionUrl = new URL(form.action || currentUrl, currentUrl).href;
      const params = new URLSearchParams();
      for (const [k, v] of formValues.entries()) params.set(k, v);
      if (form.method === "POST") {
        const res = await doFetch(actionUrl, {
          method: "POST",
          contentType: "application/x-www-form-urlencoded",
          body: params.toString()
        });
        return { ok: true, ...res };
      }
      const u = new URL(actionUrl);
      for (const [k, v] of params.entries()) u.searchParams.set(k, v);
      const res = await doFetch(u.href, { method: "GET" });
      return { ok: true, ...res };
    };

    const resolveFieldName = (selector) => {
      const s = String(selector ?? "").trim();
      const nameAttr = /name\s*=\s*["']?([^"'\]]+)["']?/i.exec(s);
      if (nameAttr) return nameAttr[1];
      if (s.startsWith("#")) return s.slice(1);
      return s;
    };

    const handle = {
      engineKind: "http-driver",
      sessionId,
      userDataDir,
      async navigate(url) {
        return doFetch(String(url));
      },
      async snapshot() {
        if (closed) throw new BrowserEngineError("session_closed", "Browser session is closed.", { status: 410 });
        const form = parseFormInfo(currentHtml);
        return {
          url: currentUrl,
          title: currentTitle,
          status: currentStatus,
          text: stripHtmlToText(currentHtml),
          elements: (form?.inputs ?? []).map((i) => ({ tag: "input", name: i.name, id: i.id, type: i.type }))
        };
      },
      async screenshot() {
        if (closed) throw new BrowserEngineError("session_closed", "Browser session is closed.", { status: 410 });
        return {
          mimeType: "image/png",
          dataBase64: MINIMAL_PNG_BASE64,
          width: viewport.width,
          height: viewport.height
        };
      },
      async fill({ selector, name, value = "" } = {}) {
        if (closed) throw new BrowserEngineError("session_closed", "Browser session is closed.", { status: 410 });
        const field = name || resolveFieldName(selector);
        if (field) formValues.set(field, String(value));
        return { ok: true };
      },
      async type({ selector, name, text = "" } = {}) {
        if (closed) throw new BrowserEngineError("session_closed", "Browser session is closed.", { status: 410 });
        const field = name || resolveFieldName(selector);
        if (field) formValues.set(field, (formValues.get(field) ?? "") + String(text));
        return { ok: true };
      },
      async click({ selector = null } = {}) {
        if (closed) throw new BrowserEngineError("session_closed", "Browser session is closed.", { status: 410 });
        const sel = String(selector ?? "");
        if (/submit|button|login|sign-in|verify/i.test(sel) || parseFormInfo(currentHtml)) {
          return submitActiveForm();
        }
        const hrefMatch = /<a[^>]+href\s*=\s*["']([^"']+)["']/i.exec(currentHtml);
        if (hrefMatch) {
          const next = new URL(hrefMatch[1], currentUrl).href;
          const res = await doFetch(next);
          return { ok: true, ...res };
        }
        return { ok: true, url: currentUrl, title: currentTitle };
      },
      async touch({ x = 0, y = 0 } = {}) {
        if (closed) throw new BrowserEngineError("session_closed", "Browser session is closed.", { status: 410 });
        return { ok: true, x, y };
      },
      async pressKey({ key = "Enter" } = {}) {
        if (closed) throw new BrowserEngineError("session_closed", "Browser session is closed.", { status: 410 });
        if (String(key).toLowerCase() === "enter") return submitActiveForm();
        return { ok: true };
      },
      async scroll({ deltaX = 0, deltaY = 0 } = {}) {
        if (closed) throw new BrowserEngineError("session_closed", "Browser session is closed.", { status: 410 });
        return { ok: true, deltaX, deltaY };
      },
      async upload() {
        if (closed) throw new BrowserEngineError("session_closed", "Browser session is closed.", { status: 410 });
        throw new BrowserEngineError(
          "upload_requires_browser",
          "File uploads require a real Chromium/CDP browser session; the HTTP fallback cannot upload files.",
          { status: 501 }
        );
      },
      async evaluate({ expression = "", mode = "agent" } = {}) {
        if (closed) throw new BrowserEngineError("session_closed", "Browser session is closed.", { status: 410 });
        if (mode === "agent") assertAgentExpressionSafe(expression);
        const expr = String(expression).trim();
        if (expr === "document.title") return { value: currentTitle };
        if (expr === "location.href") return { value: currentUrl };
        if (expr === "location.origin") {
          try { return { value: new URL(currentUrl).origin }; } catch { return { value: "" }; }
        }
        if (expr === "document.body.innerText") return { value: stripHtmlToText(currentHtml) };
        return { value: null };
      },
      async logs() {
        return { console: [...consoleLogs], network: [...networkLogs] };
      },
      async getState() {
        let origin = null;
        try { origin = new URL(currentUrl).origin; } catch { origin = null; }
        return { url: currentUrl, title: currentTitle, origin, closed };
      },
      async startScreencast(onFrame) {
        if (typeof onFrame === "function") {
          screencastListeners.add(onFrame);
          emitFrame();
        }
      },
      async stopScreencast(onFrame = null) {
        if (onFrame) screencastListeners.delete(onFrame);
        else screencastListeners.clear();
      },
      // Internal server-side state export used ONLY by owner-authorized profile save;
      // raw cookies are written directly to 0600 disk storage and never returned to callers.
      async exportStateTo(targetUserDataDir, { allowedOrigins = null } = {}) {
        if (!targetUserDataDir) return { exportedOrigins: [] };
        ensureDir(targetUserDataDir, DIR_MODE);
        const plain = {};
        const exportedOrigins = [];
        for (const [origin, jar] of cookiesByOrigin.entries()) {
          if (Array.isArray(allowedOrigins) && !allowedOrigins.includes(origin.toLowerCase())) continue;
          plain[origin] = Object.fromEntries(jar.entries());
          exportedOrigins.push(origin);
        }
        writeJsonAtomic(path.join(targetUserDataDir, "cookies.json"), plain, FILE_MODE);
        return { exportedOrigins };
      },
      async close() {
        if (closed) return;
        closed = true;
        screencastListeners.clear();
        if (!persistent) {
          cookiesByOrigin.clear();
        }
      }
    };

    if (initialUrl) {
      await handle.navigate(initialUrl);
    }
    return handle;
  }
}

export class CdpBrowserEngine {
  constructor({
    driver = null,
    executablePath = null,
    env = process.env,
    spawnImpl = spawn,
    wsFactory = (url) => new WebSocket(url),
    headless = true
  } = {}) {
    this.driver = driver;
    this.executablePath = executablePath;
    this.env = env;
    this.spawnImpl = spawnImpl;
    this.wsFactory = wsFactory;
    this.headless = headless;
    this.profileProcesses = new Map();
  }

  async attachToCdpEndpoint(wsUrl, { initialUrl = null, userDataDir = null, viewport = { width: 1280, height: 800 }, childProcess = null, onCloseCleanup = null } = {}) {
    const client = new CdpProtocolClient(wsUrl, { wsFactory: this.wsFactory });
    await client.connect();
    const { targetId } = await client.send("Target.createTarget", { url: "about:blank" });
    const { sessionId: cdpSessionId } = await client.send("Target.attachToTarget", { targetId, flatten: true });
    await client.send("Page.enable", {}, { sessionId: cdpSessionId });
    await client.send("Runtime.enable", {}, { sessionId: cdpSessionId });
    const page = createCdpPageHandle({
      client,
      cdpSessionId,
      targetId,
      childProcess,
      userDataDir,
      viewport,
      onCloseCleanup
    });
    await page.importStateFrom?.(userDataDir);
    if (initialUrl) await page.navigate(initialUrl);
    return page;
  }

  async launchSession(opts = {}) {
    if (this.driver && typeof this.driver.launchSession === "function") {
      return this.driver.launchSession(opts);
    }
    const sharedProfile = opts.kind === "owner_authorized" && opts.userDataDir ? path.resolve(opts.userDataDir) : null;
    const releaseSharedProfile = (key, expectedEntry) => {
      const entry = this.profileProcesses.get(key);
      if (!entry || entry !== expectedEntry) return;
      entry.references -= 1;
      if (entry.references > 0) return;
      this.profileProcesses.delete(key);
      entry.released = true;
      try { entry.childProcess?.kill("SIGTERM"); } catch { /* best-effort */ }
    };
    const existing = sharedProfile ? this.profileProcesses.get(sharedProfile) : null;
    if (existing) {
      existing.references += 1;
      try {
        const wsUrl = await existing.ready;
        return await this.attachToCdpEndpoint(wsUrl, {
          initialUrl: opts.initialUrl,
          userDataDir: opts.userDataDir,
          viewport: opts.viewport,
          onCloseCleanup: () => releaseSharedProfile(sharedProfile, existing)
        });
      } catch (error) {
        releaseSharedProfile(sharedProfile, existing);
        throw error;
      }
    }
    const binary = this.executablePath || findLocalChromiumBinary(this.env);
    if (!binary) {
      // Fall back cleanly to HttpBrowserDriver when no local Chromium binary is available.
      const fallback = new HttpBrowserDriver();
      return fallback.launchSession(opts);
    }

    const args = [
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-sync",
      ...(this.headless ? ["--headless=new"] : []),
      ...(opts.userDataDir ? [`--user-data-dir=${opts.userDataDir}`] : [])
    ];
    const child = this.spawnImpl(binary, args, { stdio: ["ignore", "ignore", "pipe"] });
    const ready = new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => {
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
        reject(new BrowserEngineError("cdp_launch_timeout", "Timed out waiting for Chromium CDP endpoint.", { status: 504 }));
      }, 15_000);
      timer.unref?.();
      child.stderr?.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const m = /DevTools listening on (ws:\/\/[^\s]+)/i.exec(buf);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      });
      child.once("error", (err) => { clearTimeout(timer); reject(err); });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new BrowserEngineError("cdp_launch_failed", `Chromium exited before CDP ready (code ${code}).`, { status: 502 }));
      });
    });

    if (sharedProfile) {
      // Publish the pending startup before awaiting it. A second session for
      // the same saved profile must join this promise instead of spawning a
      // second Chromium process during the startup window.
      const entry = { ready: null, childProcess: child, references: 1, released: false };
      this.profileProcesses.set(sharedProfile, entry);
      child.once("exit", () => {
        if (this.profileProcesses.get(sharedProfile) !== entry) return;
        this.profileProcesses.delete(sharedProfile);
        entry.exited = true;
      });
      entry.ready = ready.catch((error) => {
        if (this.profileProcesses.get(sharedProfile) === entry) this.profileProcesses.delete(sharedProfile);
        entry.released = true;
        try { child.kill("SIGTERM"); } catch { /* best-effort */ }
        throw error;
      });
      try {
        const wsUrl = await entry.ready;
        return await this.attachToCdpEndpoint(wsUrl, {
          initialUrl: opts.initialUrl,
          userDataDir: opts.userDataDir,
          viewport: opts.viewport,
          onCloseCleanup: () => releaseSharedProfile(sharedProfile, entry)
        });
      } catch (error) {
        releaseSharedProfile(sharedProfile, entry);
        throw error;
      }
    }
    const wsUrl = await ready;
    return this.attachToCdpEndpoint(wsUrl, {
      initialUrl: opts.initialUrl,
      userDataDir: opts.userDataDir,
      viewport: opts.viewport,
      childProcess: child
    });
  }
}
