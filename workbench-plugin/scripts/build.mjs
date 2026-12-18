/**
 * Builds the OpenAGI Supervisor Workbench plugin into dist/<id>-<version>.zip.
 *
 * Bundles src/index.tsx as a single ES module (client.js) keeping Workbench's
 * host-provided modules external (React and @workbench/plugin*), packages server.mjs
 * alongside any schemas/notes, and zips everything together.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { zip } from "./plugin-zip.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "dist");

const HOST_MODULES = [
  "react",
  "react/jsx-runtime",
  "react-dom",
  "@workbench/plugin",
  "@workbench/plugin/ui"
];

async function bundleClient(entry) {
  const dir = mkdtempSync(join(tmpdir(), "openagi-wb-plugin-"));
  try {
    await build({
      configFile: false,
      root: dirname(entry),
      logLevel: "warn",
      plugins: [react()],
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
      build: {
        outDir: dir,
        emptyOutDir: true,
        minify: false,
        lib: { entry, formats: ["es"], fileName: () => "client.js" },
        rollupOptions: { external: HOST_MODULES }
      }
    });
    return readFileSync(join(dir, "client.js"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const manifestText = readFileSync(join(root, "workbench-plugin.json"), "utf8");
const manifest = JSON.parse(manifestText);
const files = [{ name: "workbench-plugin.json", data: manifestText }];

if (manifest.entries?.client) {
  const clientCode = await bundleClient(join(root, "src", "index.tsx"));
  files.push({ name: manifest.entries.client, data: clientCode });
}

if (manifest.entries?.server) {
  const srcPath = join(root, "src", manifest.entries.server);
  const rootPath = join(root, manifest.entries.server);
  const serverPath = existsSync(srcPath) ? srcPath : rootPath;
  files.push({ name: manifest.entries.server, data: readFileSync(serverPath) });
}

const named = [
  ...(manifest.contributes?.themes ?? []),
  manifest.contributes?.packPatch,
  ...Object.values(manifest.collections ?? {}).map((c) => c.schema),
  manifest.release?.notes
];

for (const relPath of named.filter(Boolean)) {
  files.push({ name: relPath, data: readFileSync(join(root, relPath)) });
}

mkdirSync(outDir, { recursive: true });
const outFile = join(outDir, `${manifest.id}-${manifest.version}.zip`);
const archive = zip(files);
writeFileSync(outFile, archive);
console.log(`${manifest.id}-${manifest.version}.zip (${(archive.length / 1024).toFixed(1)} KB) -> ${outFile}`);
