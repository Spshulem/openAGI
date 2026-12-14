import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "../file-utils.js";
import { dashboardPlugins, findDashboardPlugin } from "./catalog.js";

export function createPluginSettings(dataDir) {
  const file = path.join(dataDir, "dashboard-plugins.json");
  function read() {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return {};
      throw error;
    }
    if (raw?.version !== 1 || !raw.enabled || typeof raw.enabled !== "object" || Array.isArray(raw.enabled)) {
      throw new Error("Invalid dashboard plugin settings");
    }
    return raw.enabled;
  }
  function catalog() {
    const enabled = read();
    return dashboardPlugins.map((plugin) => ({ ...plugin, enabled: enabled[plugin.id] === true }));
  }
  return {
    catalog,
    enabled(id) {
      return Boolean(findDashboardPlugin(id)) && read()[id] === true;
    },
    set(id, enabled) {
      if (!findDashboardPlugin(id) || typeof enabled !== "boolean") throw new TypeError("Invalid plugin setting");
      // Read and atomically replace synchronously, with no gap for another
      // request in this daemon to overwrite an independent toggle.
      const previous = read();
      if ((previous[id] === true) !== enabled) {
        writeJsonAtomic(file, { version: 1, enabled: { ...previous, [id]: enabled } });
      }
      return catalog();
    }
  };
}
