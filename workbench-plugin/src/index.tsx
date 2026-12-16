import { ShieldCheck } from "lucide-react";
import { definePlugin } from "@workbench/plugin";
import { OpenAGISettingsGroup } from "./connection";
import { SupervisorSearchProvider } from "./search";
import {
  SupervisorPage,
  SupervisorRowBadge,
  SupervisorRowLine
} from "./SupervisorPage";

export default definePlugin({
  id: "supervisor",
  name: "Supervisor",
  description:
    "Independent Fleet Supervisor for Workbench: sits directly below Manager under Home when enabled, surfaces proactive needs-you proposals, and runs on your local CLI runner (with optional OpenAGI fleet sync).",
  slots: {
    "home.row": {
      key: "supervisor",
      label: "Supervisor",
      subtitle: "Fleet triage & oversight",
      icon: ShieldCheck,
      Component: SupervisorPage,
      Line: SupervisorRowLine,
      Badge: SupervisorRowBadge
    },
    "app.search": {
      label: "Supervisor · OpenAGI",
      Component: SupervisorSearchProvider
    },
    "settings.group": {
      page: "general",
      Component: OpenAGISettingsGroup
    }
  }
});
