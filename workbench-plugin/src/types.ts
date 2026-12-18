export type SupervisorMode = "observe" | "propose" | "auto";

export type PluginSettings = {
  openagiUrl?: string;
  pollIntervalSec?: number;
};

export type OpenChatLink = {
  app?: string;
  workbenchPath?: string | null;
  url?: string | null;
  label?: string | null;
};

export type SupervisorOption = {
  label: string;
  op?: string;
  value?: string | number | null;
  action?: string;
  answer?: string;
  primary?: boolean;
  destructive?: boolean;
  needsConfirm?: boolean;
};

export type SupervisorBrief = {
  goal?: string | null;
  status?: string | null;
  decision?: string | null;
  context?: string | null;
  recommendation?: string | null;
};

export type SupervisorCard = {
  id: string;
  kind?: string;
  title?: string;
  headline?: string;
  summary?: string;
  project?: string;
  workspace?: string;
  repo?: string;
  branch?: string;
  threadKey?: string;
  prRef?: string;
  prUrl?: string;
  ciState?: string;
  mergeState?: string;
  mergeAsk?: boolean;
  risky?: boolean;
  recommendation?: string;
  cardRevision?: string;
  options?: Array<string | SupervisorOption>;
  primaryAction?: SupervisorOption | null;
  secondaryAction?: SupervisorOption | null;
  extraActions?: SupervisorOption[];
  brief?: SupervisorBrief;
  openChat?: OpenChatLink | null;
};

export type FleetThread = {
  key: string;
  kind?: string;
  title?: string;
  workspace?: string;
  project?: string;
  branch?: string;
  repo?: string;
  agentStatus?: string;
  state?: string;
  lastActivityAt?: string;
  lastAgentText?: string;
  prRefs?: string[];
  openChat?: OpenChatLink | null;
};

export type WorkbenchSyncStatus = {
  configured?: boolean;
  connected?: boolean;
  mode?: string | null;
  email?: string | null;
  expiresAt?: string | null;
  expired?: boolean;
};

export type SupervisorState = {
  connected: boolean;
  error?: string;
  mode: SupervisorMode;
  needsYouCount: number;
  cards: SupervisorCard[];
  threads: FleetThread[];
  workbench: WorkbenchSyncStatus | null;
  scannedAt: string | null;
};

export type ChatMessage = {
  id?: string;
  role: "user" | "assistant" | "system";
  text: string;
  at?: string | null;
};

export type ThreadTranscriptMessage = {
  role?: string;
  text?: string;
  content?: string;
  at?: string | null;
  timestamp?: string | null;
};

export type SupervisorTask = {
  id: string;
  title: string;
  status?: string;
  queue?: string;
  source?: string;
  createdAt?: string | null;
  updatedAt?: string | null;
};

export type OpenAGIConnection = {
  url: string;
  token: string;
  pollIntervalSec: number;
  enabled: boolean;
};

export type OpenAGISearchHit = {
  id: string;
  chatId?: string | null;
  kind: string;
  title: string;
  subtitle?: string | null;
  snippet?: string | null;
  path: string;
  badge?: string | null;
  updatedAt?: string | null;
};

export type PrecedentData = {
  external_id?: string | null;
  category: string;
  repo?: string | null;
  project?: string | null;
  pattern_summary?: string | null;
  rule: string;
  action?: string | null;
  answer?: string | null;
  directive?: string | null;
  approval_count?: number;
  advisory_only?: boolean;
  source?: string | null;
  created_at: string;
};

export type ContractData = {
  external_id?: string | null;
  thread_key: string;
  title?: string | null;
  repo?: string | null;
  pr_ref?: string | null;
  goal: string;
  done_criteria?: string | null;
  workflow_kind?: string | null;
  current_stage?: string | null;
  status: "active" | "awaiting_owner_gate" | "blocked_on_owner" | "verified_done";
  source?: string | null;
  created_at: string;
};

export type CharterData = {
  external_id?: string | null;
  project: string;
  repo?: string | null;
  mode: "continuous_iteration" | "milestone_ship" | "ongoing_ops";
  cadence?: string | null;
  objective?: string | null;
  strategy?: string | null;
  success_criteria?: string[];
  safe_autonomy?: string[];
  approval_gates?: string[];
  source?: string | null;
  created_at: string;
};
