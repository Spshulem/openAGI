import { ShieldCheck } from "lucide-react";
import { definePlugin } from "@workbench/plugin";
import { OpenAGISettingsGroup } from "./connection";
import { SupervisorPage } from "./SupervisorPage";

export default definePlugin({
  id: "supervisor",
  name: "Supervisor",
  description:
    "Fleet Supervisor for Workbench: review needs-you decisions, inspect and nudge agent threads, chat with the Supervisor, and manage tasks.",
  slots: {
    "app.page": {
      key: "supervisor",
      label: "Supervisor",
      icon: ShieldCheck,
      Component: SupervisorPage
    },
    "settings.group": {
      page: "general",
      Component: OpenAGISettingsGroup
    }
  }
});
