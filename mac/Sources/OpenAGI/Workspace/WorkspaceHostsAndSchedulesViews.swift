import Foundation
import SupervisorChannelsKit
import SwiftUI

// MARK: - Models for GET /nodes & GET /cron

struct MacNodeInfo: Decodable, Equatable, Identifiable {
  let nodeId: String
  let name: String?
  let role: String?
  let url: String?
  let version: String?
  let platform: String?
  let lastSeenAt: String?
  let status: String?
  let isSelf: Bool

  var id: String { nodeId }

  var displayName: String {
    if let name = name?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
      return name
    }
    if let url = url, let host = URL(string: url)?.host, !host.isEmpty {
      return host
    }
    return nodeId
  }

  var isOnline: Bool {
    (status ?? "").lowercased() == "online" || isSelf
  }

  enum CodingKeys: String, CodingKey {
    case nodeId, name, role, url, version, platform, lastSeenAt, status
    case isSelf = "self"
  }

  init(
    nodeId: String,
    name: String? = nil,
    role: String? = nil,
    url: String? = nil,
    version: String? = nil,
    platform: String? = nil,
    lastSeenAt: String? = nil,
    status: String? = nil,
    isSelf: Bool = false
  ) {
    self.nodeId = nodeId
    self.name = name
    self.role = role
    self.url = url
    self.version = version
    self.platform = platform
    self.lastSeenAt = lastSeenAt
    self.status = status
    self.isSelf = isSelf
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    nodeId = (try? c.decode(String.self, forKey: .nodeId)) ?? UUID().uuidString
    name = try? c.decodeIfPresent(String.self, forKey: .name)
    role = try? c.decodeIfPresent(String.self, forKey: .role)
    url = try? c.decodeIfPresent(String.self, forKey: .url)
    version = try? c.decodeIfPresent(String.self, forKey: .version)
    platform = try? c.decodeIfPresent(String.self, forKey: .platform)
    lastSeenAt = try? c.decodeIfPresent(String.self, forKey: .lastSeenAt)
    status = try? c.decodeIfPresent(String.self, forKey: .status)
    isSelf = (try? c.decodeIfPresent(Bool.self, forKey: .isSelf)) ?? false
  }
}

struct MacNodesResponse: Decodable {
  let nodes: [MacNodeInfo]
  let newestVersion: String?

  enum CodingKeys: String, CodingKey { case nodes, newestVersion }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    nodes = (try? c.decodeIfPresent([MacNodeInfo].self, forKey: .nodes)) ?? []
    newestVersion = try? c.decodeIfPresent(String.self, forKey: .newestVersion)
  }
}

struct MacCronJob: Decodable, Equatable, Identifiable {
  struct Input: Decodable, Equatable {
    let prompt: String?
    let oneShot: Bool?
    let channel: String?
  }

  let id: String
  let name: String
  let enabled: Bool
  let task: String?
  let intervalMs: Int?
  let dailyAt: String?
  let days: [Int]?
  let nextRunAt: String?
  let lastRunAt: String?
  let lastStatus: String?
  let lastError: String?
  let input: Input?

  enum CodingKeys: String, CodingKey {
    case id, name, enabled, task, intervalMs, dailyAt, days, nextRunAt, lastRunAt, lastStatus, lastError, input
  }

  init(
    id: String,
    name: String,
    enabled: Bool = true,
    task: String? = nil,
    intervalMs: Int? = nil,
    dailyAt: String? = nil,
    days: [Int]? = nil,
    nextRunAt: String? = nil,
    lastRunAt: String? = nil,
    lastStatus: String? = nil,
    lastError: String? = nil,
    input: Input? = nil
  ) {
    self.id = id
    self.name = name
    self.enabled = enabled
    self.task = task
    self.intervalMs = intervalMs
    self.dailyAt = dailyAt
    self.days = days
    self.nextRunAt = nextRunAt
    self.lastRunAt = lastRunAt
    self.lastStatus = lastStatus
    self.lastError = lastError
    self.input = input
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = (try? c.decode(String.self, forKey: .id)) ?? UUID().uuidString
    name = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? id
    enabled = (try? c.decodeIfPresent(Bool.self, forKey: .enabled)) ?? true
    task = try? c.decodeIfPresent(String.self, forKey: .task)
    intervalMs = try? c.decodeIfPresent(Int.self, forKey: .intervalMs)
    dailyAt = try? c.decodeIfPresent(String.self, forKey: .dailyAt)
    days = try? c.decodeIfPresent([Int].self, forKey: .days)
    nextRunAt = try? c.decodeIfPresent(String.self, forKey: .nextRunAt)
    lastRunAt = try? c.decodeIfPresent(String.self, forKey: .lastRunAt)
    lastStatus = try? c.decodeIfPresent(String.self, forKey: .lastStatus)
    lastError = try? c.decodeIfPresent(String.self, forKey: .lastError)
    input = try? c.decodeIfPresent(Input.self, forKey: .input)
  }

  var scheduleLabel: String {
    if let dailyAt, !dailyAt.isEmpty {
      if let days, !days.isEmpty, days.count < 7 {
        let names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
        let mapped = days.compactMap { (0..<7).contains($0) ? names[$0] : nil }.joined(separator: ",")
        return "\(mapped) at \(dailyAt)"
      }
      return "Daily at \(dailyAt)"
    }
    if let ms = intervalMs, ms > 0 {
      let secs = ms / 1000
      if secs < 60 { return "Every \(secs)s" }
      if secs < 3600 { return "Every \(secs / 60)m" }
      return "Every \(secs / 3600)h"
    }
    if input?.oneShot == true { return "One-shot" }
    return "Manual"
  }
}

struct MacCronRunRecord: Decodable, Equatable {
  let jobId: String?
  let runId: String?
  let status: String?
  let startedAt: String?
}

struct MacCronRunsResponse: Decodable {
  let running: [MacCronRunRecord]
  let runs: [MacCronRunRecord]

  enum CodingKeys: String, CodingKey { case running, runs }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    running = (try? c.decodeIfPresent([MacCronRunRecord].self, forKey: .running)) ?? []
    runs = (try? c.decodeIfPresent([MacCronRunRecord].self, forKey: .runs)) ?? []
  }
}

// MARK: - Live Store for Hosts & Schedules

@MainActor
final class WorkspaceInfraStore: ObservableObject {
  static let shared = WorkspaceInfraStore()

  @Published private(set) var nodes: [MacNodeInfo] = []
  @Published private(set) var newestVersion: String? = nil
  @Published private(set) var hubLatencyMs: Int? = nil
  @Published private(set) var loadingNodes = false
  @Published private(set) var nodesError: String? = nil

  @Published private(set) var cronJobs: [MacCronJob] = []
  @Published private(set) var runningJobIds: Set<String> = []
  @Published private(set) var loadingCron = false
  @Published private(set) var cronError: String? = nil
  @Published private(set) var busyJobIds: Set<String> = []
  @Published private(set) var jobNotes: [String: FleetNote] = [:]

  func refreshNodes() async {
    loadingNodes = true
    defer { loadingNodes = false }
    let started = Date()
    var req = URLRequest(url: AppState.buildURL(base: AppState.shared.baseURL, path: "/nodes"))
    req.httpMethod = "GET"
    req.timeoutInterval = 8
    authed(&req)
    do {
      let (data, response) = try await URLSession.shared.data(for: req)
      try AppState.ensureOK(response, data)
      hubLatencyMs = max(1, Int((Date().timeIntervalSince(started) * 1000).rounded()))
      let decoded = try JSONDecoder().decode(MacNodesResponse.self, from: data)
      nodes = decoded.nodes
      newestVersion = decoded.newestVersion
      nodesError = nil
    } catch {
      nodesError = error.localizedDescription
    }
  }

  func refreshCron() async {
    loadingCron = true
    defer { loadingCron = false }
    var jobsReq = URLRequest(url: AppState.buildURL(base: AppState.shared.baseURL, path: "/cron"))
    jobsReq.httpMethod = "GET"
    jobsReq.timeoutInterval = 8
    authed(&jobsReq)

    var runsReq = URLRequest(url: AppState.buildURL(base: AppState.shared.baseURL, path: "/cron/runs?limit=20"))
    runsReq.httpMethod = "GET"
    runsReq.timeoutInterval = 8
    authed(&runsReq)

    do {
      let (jobsData, jobsResp) = try await URLSession.shared.data(for: jobsReq)
      try AppState.ensureOK(jobsResp, jobsData)
      cronJobs = try JSONDecoder().decode([MacCronJob].self, from: jobsData)
      cronError = nil
    } catch {
      cronError = error.localizedDescription
    }

    if let (runsData, runsResp) = try? await URLSession.shared.data(for: runsReq),
       (200..<300).contains((runsResp as? HTTPURLResponse)?.statusCode ?? 0),
       let decoded = try? JSONDecoder().decode(MacCronRunsResponse.self, from: runsData) {
      runningJobIds = Set(decoded.running.compactMap(\.jobId))
    }
  }

  func setJobEnabled(_ job: MacCronJob, enabled: Bool) async {
    guard !busyJobIds.contains(job.id) else { return }
    busyJobIds.insert(job.id)
    defer { busyJobIds.remove(job.id) }
    let encodedId = job.id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? job.id
    var req = URLRequest(url: AppState.buildURL(base: AppState.shared.baseURL, path: "/workspace/jobs/\(encodedId)"))
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try? JSONSerialization.data(withJSONObject: ["enabled": enabled])
    req.timeoutInterval = 12
    authed(&req)
    do {
      let (data, response) = try await URLSession.shared.data(for: req)
      try AppState.ensureOK(response, data)
      jobNotes[job.id] = FleetNote(text: enabled ? "Resumed." : "Paused.", isError: false)
      await refreshCron()
    } catch {
      jobNotes[job.id] = FleetNote(text: error.localizedDescription, isError: true)
    }
  }

  func runJobNow(_ job: MacCronJob) async {
    guard !busyJobIds.contains(job.id) else { return }
    busyJobIds.insert(job.id)
    defer { busyJobIds.remove(job.id) }
    let encodedId = job.id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? job.id
    var req = URLRequest(url: AppState.buildURL(base: AppState.shared.baseURL, path: "/cron/\(encodedId)/run"))
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = Data("{}".utf8)
    req.timeoutInterval = 20
    authed(&req)
    do {
      let (data, response) = try await URLSession.shared.data(for: req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
      let status = obj?["status"] as? String
      if (200..<300).contains(code) {
        if status == "accepted" {
          jobNotes[job.id] = FleetNote(text: "Running in background…", isError: false)
        } else if let ms = obj?["durationMs"] as? Int {
          jobNotes[job.id] = FleetNote(text: "Completed in \(ms)ms.", isError: false)
        } else {
          jobNotes[job.id] = FleetNote(text: "Triggered.", isError: false)
        }
      } else if code == 409 {
        jobNotes[job.id] = FleetNote(text: "Already running.", isError: false)
      } else {
        let msg = (obj?["error"] as? String) ?? "Run failed (HTTP \(code))."
        jobNotes[job.id] = FleetNote(text: msg, isError: true)
      }
      await refreshCron()
    } catch {
      jobNotes[job.id] = FleetNote(text: error.localizedDescription, isError: true)
    }
  }

  private func authed(_ req: inout URLRequest) {
    if let token = AppState.shared.authToken(), !token.isEmpty {
      req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
    req.setValue("openagi-mac", forHTTPHeaderField: "X-OpenAGI-Client")
  }
}

// MARK: - Hosts & Load Balancer View

struct WorkspaceHostsView: View {
  @ObservedObject var store: WorkspaceInfraStore
  @ObservedObject var fleet: FleetConsumer

  private struct HostLoadRow: Identifiable {
    let id: String
    let name: String
    let role: String
    let platform: String?
    let version: String?
    let online: Bool
    let isSelf: Bool
    let activeAgents: Int
    let totalAgents: Int
    let lastSeenAt: String?
    let latencyMs: Int?
  }

  private var hostRows: [HostLoadRow] {
    // Aggregate fleet thread distribution by normalized host label.
    var activeByHost: [String: Int] = [:]
    var totalByHost: [String: Int] = [:]
    var displayByHost: [String: String] = [:]

    var labelForServerId: [String: String] = [:]
    for ws in fleet.workspaces {
      if let sid = ws.defaultTarget?.serverId, !sid.isEmpty,
         let label = ws.defaultTarget?.hostLabel, !label.isEmpty {
        labelForServerId[sid] = label
      }
    }

    for thread in fleet.threads {
      let rawHost = (thread.host ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      let resolved = rawHost.hasPrefix("srv_") ? (labelForServerId[rawHost] ?? rawHost) : (rawHost.isEmpty ? "local" : rawHost)
      let key = resolved.lowercased()
      displayByHost[key] = resolved
      totalByHost[key, default: 0] += 1
      let st = (thread.state ?? "").lowercased()
      if st == "running" || st == "initializing" {
        activeByHost[key, default: 0] += 1
      }
    }

    var rows: [HostLoadRow] = []
    var matchedHostKeys = Set<String>()

    for node in store.nodes {
      let candidateKeys = [
        node.displayName.lowercased(),
        node.nodeId.lowercased(),
        node.isSelf ? "local" : ""
      ].filter { !$0.isEmpty }
      var active = 0
      var total = 0
      for key in candidateKeys {
        if let t = totalByHost[key], matchedHostKeys.insert(key).inserted {
          total += t
          active += activeByHost[key] ?? 0
        }
      }
      rows.append(HostLoadRow(
        id: node.id,
        name: node.displayName,
        role: (node.role ?? "node").capitalized,
        platform: node.platform,
        version: node.version,
        online: node.isOnline,
        isSelf: node.isSelf,
        activeAgents: active,
        totalAgents: total,
        lastSeenAt: node.lastSeenAt,
        latencyMs: node.isSelf ? store.hubLatencyMs : nil
      ))
    }

    // Also include any Paseo/remote hosts observed in fleet threads that are not in /nodes.
    for (key, total) in totalByHost where !matchedHostKeys.contains(key) {
      rows.append(HostLoadRow(
        id: "fleet:\(key)",
        name: displayByHost[key] ?? key,
        role: "Fleet Host",
        platform: nil,
        version: nil,
        online: true,
        isSelf: false,
        activeAgents: activeByHost[key] ?? 0,
        totalAgents: total,
        lastSeenAt: nil,
        latencyMs: nil
      ))
    }

    return rows.sorted { a, b in
      if a.online != b.online { return a.online }
      if a.activeAgents != b.activeAgents { return a.activeAgents > b.activeAgents }
      if a.totalAgents != b.totalAgents { return a.totalAgents > b.totalAgents }
      return a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
    }
  }

  var body: some View {
    let rows = hostRows
    let onlineCount = rows.filter(\.online).count
    let totalActive = rows.reduce(0) { $0 + $1.activeAgents }
    let totalWatched = rows.reduce(0) { $0 + $1.totalAgents }
    let shareDenominator = max(1, totalActive > 0 ? totalActive : totalWatched)

    VStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x4) {
      HStack(spacing: WorkspaceTheme.Spacing.x3) {
        VStack(alignment: .leading, spacing: 2) {
          Text("Hosts & Load Balancer")
            .font(WorkspaceTheme.Typography.section)
            .foregroundStyle(WorkspaceTheme.ink)
          Text("Live topology across enrolled OpenAGI hosts and Paseo worker machines")
            .font(WorkspaceTheme.Typography.caption)
            .foregroundStyle(WorkspaceTheme.muted)
        }
        Spacer()
        if let ms = store.hubLatencyMs {
          Text("Hub \(ms)ms")
            .font(WorkspaceTheme.Typography.dataMono)
            .foregroundStyle(WorkspaceTheme.live)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(WorkspaceTheme.live.opacity(0.12), in: Capsule())
        }
        WorkspaceActionButton(small: true) {
          Task {
            await store.refreshNodes()
            await fleet.refresh()
          }
        } label: {
          if store.loadingNodes {
            ProgressView().controlSize(.mini)
          } else {
            Label("Refresh", systemImage: "arrow.clockwise")
          }
        }
        .disabled(store.loadingNodes)
      }

      HStack(spacing: WorkspaceTheme.Spacing.x3) {
        metricTile(title: "Hosts Online", value: "\(onlineCount)/\(rows.count)", tint: onlineCount > 0 ? WorkspaceTheme.live : WorkspaceTheme.alert)
        metricTile(title: "Active Agents", value: "\(totalActive)", tint: totalActive > 0 ? WorkspaceTheme.live : WorkspaceTheme.muted)
        metricTile(title: "Watched Sessions", value: "\(totalWatched)", tint: WorkspaceTheme.ink)
      }

      if let err = store.nodesError {
        Text(err)
          .font(WorkspaceTheme.Typography.caption)
          .foregroundStyle(WorkspaceTheme.alert)
          .padding(WorkspaceTheme.Spacing.x3)
          .frame(maxWidth: .infinity, alignment: .leading)
          .workspaceCardSurface()
      }

      if rows.isEmpty && !store.loadingNodes {
        Text("No hosts reported yet. Ensure the OpenAGI daemon is running.")
          .font(WorkspaceTheme.Typography.secondary)
          .foregroundStyle(WorkspaceTheme.muted)
          .frame(maxWidth: .infinity, alignment: .center)
          .padding(.vertical, WorkspaceTheme.Spacing.x8)
      } else {
        WorkspaceRowGroup {
          ForEach(Array(rows.enumerated()), id: \.element.id) { idx, host in
            if idx > 0 { WorkspaceHairline(leadingInset: WorkspaceTheme.Spacing.x4) }
            let loadCount = totalActive > 0 ? host.activeAgents : host.totalAgents
            let share = Double(loadCount) / Double(shareDenominator)
            let sharePct = Int((share * 100).rounded())

            VStack(alignment: .leading, spacing: 6) {
              HStack(spacing: 8) {
                Circle()
                  .fill(host.online ? WorkspaceTheme.live : WorkspaceTheme.alert)
                  .frame(width: 7, height: 7)
                Text(host.name)
                  .font(WorkspaceTheme.Typography.body.weight(.semibold))
                  .foregroundStyle(WorkspaceTheme.ink)
                  .lineLimit(1)
                Text(host.isSelf ? "\(host.role) · This Mac" : host.role)
                  .font(.caption2.weight(.medium))
                  .foregroundStyle(WorkspaceTheme.muted)
                  .padding(.horizontal, 6)
                  .padding(.vertical, 1)
                  .background(WorkspaceTheme.surfaceFill, in: Capsule())
                if let ver = host.version, !ver.isEmpty {
                  Text("v\(ver)")
                    .font(WorkspaceTheme.Typography.dataMono)
                    .foregroundStyle(WorkspaceTheme.muted)
                }
                Spacer(minLength: 6)
                if let ms = host.latencyMs {
                  Text("\(ms)ms")
                    .font(WorkspaceTheme.Typography.dataMono)
                    .foregroundStyle(WorkspaceTheme.muted)
                }
                Text(host.online ? "Online" : "Offline")
                  .font(.caption2.weight(.semibold))
                  .foregroundStyle(host.online ? WorkspaceTheme.live : WorkspaceTheme.alert)
              }

              HStack(spacing: 10) {
                GeometryReader { geo in
                  ZStack(alignment: .leading) {
                    RoundedRectangle(cornerRadius: 3, style: .continuous)
                      .fill(WorkspaceTheme.surfaceFill)
                    RoundedRectangle(cornerRadius: 3, style: .continuous)
                      .fill(host.online ? WorkspaceTheme.live : WorkspaceTheme.muted.opacity(0.4))
                      .frame(width: max(loadCount > 0 ? 6 : 0, geo.size.width * share))
                  }
                }
                .frame(height: 5)

                Text("\(host.activeAgents) active · \(host.totalAgents) total (\(sharePct)%)")
                  .font(WorkspaceTheme.Typography.dataMono)
                  .foregroundStyle(WorkspaceTheme.muted)
                  .fixedSize()
              }

              if let seen = host.lastSeenAt.flatMap(FleetWatching.parseDate) {
                Text("Last heartbeat \(FleetThreadSummary.ago(seen, now: Date()))\(host.platform.map { " · \($0)" } ?? "")")
                  .font(.caption2)
                  .foregroundStyle(WorkspaceTheme.muted)
              }
            }
            .padding(.horizontal, WorkspaceTheme.Spacing.x4)
            .padding(.vertical, WorkspaceTheme.Spacing.x3)
          }
        }
      }
    }
    .task {
      await store.refreshNodes()
    }
  }

  private func metricTile(title: String, value: String, tint: Color) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(title)
        .font(WorkspaceTheme.Typography.caption)
        .foregroundStyle(WorkspaceTheme.muted)
      Text(value)
        .font(.system(size: 18, weight: .bold).monospacedDigit())
        .foregroundStyle(tint)
    }
    .padding(.horizontal, WorkspaceTheme.Spacing.x4)
    .padding(.vertical, WorkspaceTheme.Spacing.x3)
    .frame(maxWidth: .infinity, alignment: .leading)
    .workspaceCardSurface()
  }
}

// MARK: - Schedules View

struct WorkspaceSchedulesView: View {
  @ObservedObject var store: WorkspaceInfraStore
  @ObservedObject var fleet: FleetConsumer

  var body: some View {
    VStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x4) {
      HStack {
        VStack(alignment: .leading, spacing: 2) {
          Text("Schedules & Automations")
            .font(WorkspaceTheme.Typography.section)
            .foregroundStyle(WorkspaceTheme.ink)
          Text("Cron jobs and fleet supervision cadence running on your main host")
            .font(WorkspaceTheme.Typography.caption)
            .foregroundStyle(WorkspaceTheme.muted)
        }
        Spacer()
        WorkspaceActionButton(small: true) {
          Task { await store.refreshCron() }
        } label: {
          if store.loadingCron {
            ProgressView().controlSize(.mini)
          } else {
            Label("Refresh", systemImage: "arrow.clockwise")
          }
        }
        .disabled(store.loadingCron)
      }

      if let status = fleet.status {
        HStack(spacing: 10) {
          Circle()
            .fill(status.enabled ? WorkspaceTheme.live : WorkspaceTheme.muted)
            .frame(width: 7, height: 7)
          VStack(alignment: .leading, spacing: 2) {
            Text("Fleet Supervisor Auto-Scan")
              .font(WorkspaceTheme.Typography.body.weight(.semibold))
              .foregroundStyle(WorkspaceTheme.ink)
            Text(FleetConsumer.statusLine(status))
              .font(WorkspaceTheme.Typography.caption)
              .foregroundStyle(WorkspaceTheme.muted)
          }
          Spacer()
          if let next = SupervisorQuietCheckFormatter.badge(nextCheckISO: fleet.nextTickAt) {
            WorkspaceQuietCheckPill(label: next)
          }
          WorkspaceActionButton(small: true) {
            Task { await fleet.scan() }
          } label: {
            Text(fleet.scanning ? "Scanning…" : "Scan now")
          }
          .disabled(fleet.scanning)
        }
        .padding(.horizontal, WorkspaceTheme.Spacing.x4)
        .padding(.vertical, WorkspaceTheme.Spacing.x3)
        .workspaceCardSurface()
      }

      if let err = store.cronError {
        Text(err)
          .font(WorkspaceTheme.Typography.caption)
          .foregroundStyle(WorkspaceTheme.alert)
          .padding(WorkspaceTheme.Spacing.x3)
          .frame(maxWidth: .infinity, alignment: .leading)
          .workspaceCardSurface()
      }

      if store.cronJobs.isEmpty && !store.loadingCron {
        Text("No scheduled cron jobs configured.")
          .font(WorkspaceTheme.Typography.secondary)
          .foregroundStyle(WorkspaceTheme.muted)
          .frame(maxWidth: .infinity, alignment: .center)
          .padding(.vertical, WorkspaceTheme.Spacing.x8)
      } else {
        WorkspaceRowGroup {
          ForEach(Array(store.cronJobs.enumerated()), id: \.element.id) { idx, job in
            if idx > 0 { WorkspaceHairline(leadingInset: WorkspaceTheme.Spacing.x4) }
            let isRunning = store.runningJobIds.contains(job.id)
            let isBusy = store.busyJobIds.contains(job.id)

            VStack(alignment: .leading, spacing: 5) {
              HStack(spacing: 8) {
                Circle()
                  .fill(isRunning ? WorkspaceTheme.caution : (job.enabled ? WorkspaceTheme.live : WorkspaceTheme.muted.opacity(0.4)))
                  .frame(width: 7, height: 7)
                VStack(alignment: .leading, spacing: 2) {
                  HStack(spacing: 6) {
                    Text(job.name)
                      .font(WorkspaceTheme.Typography.body.weight(.medium))
                      .foregroundStyle(job.enabled ? WorkspaceTheme.ink : WorkspaceTheme.muted)
                      .lineLimit(1)
                    Text(job.scheduleLabel)
                      .font(WorkspaceTheme.Typography.dataMono)
                      .foregroundStyle(WorkspaceTheme.muted)
                      .padding(.horizontal, 6)
                      .padding(.vertical, 1)
                      .background(WorkspaceTheme.surfaceFill, in: Capsule())
                    if isRunning {
                      Text("Running")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(WorkspaceTheme.caution)
                    }
                  }
                  HStack(spacing: 8) {
                    if let next = job.nextRunAt.flatMap(FleetWatching.parseDate), job.enabled {
                      Text("Next: \(FleetThreadSummary.clock(next, now: Date()))")
                        .font(.caption2)
                        .foregroundStyle(WorkspaceTheme.muted)
                    } else if !job.enabled {
                      Text("Paused")
                        .font(.caption2)
                        .foregroundStyle(WorkspaceTheme.muted)
                    }
                    if let last = job.lastRunAt.flatMap(FleetWatching.parseDate) {
                      Text("· Last \(FleetThreadSummary.ago(last, now: Date()))")
                        .font(.caption2)
                        .foregroundStyle(WorkspaceTheme.muted)
                    }
                    if let status = job.lastStatus, !status.isEmpty {
                      Text("· \(status)")
                        .font(.caption2)
                        .foregroundStyle(status == "ok" ? WorkspaceTheme.live : WorkspaceTheme.caution)
                    }
                  }
                }
                Spacer(minLength: 6)
                WorkspaceActionButton(small: true) {
                  Task { await store.setJobEnabled(job, enabled: !job.enabled) }
                } label: {
                  Text(job.enabled ? "Pause" : "Resume")
                }
                .disabled(isBusy)

                WorkspaceActionButton(prominent: false, small: true) {
                  Task { await store.runJobNow(job) }
                } label: {
                  Label("Run now", systemImage: "play.fill")
                }
                .disabled(isBusy || isRunning)
              }

              if let prompt = job.input?.prompt, !prompt.isEmpty {
                Text(prompt)
                  .font(WorkspaceTheme.Typography.caption)
                  .foregroundStyle(WorkspaceTheme.muted)
                  .lineLimit(1)
              }
              if let note = store.jobNotes[job.id] {
                Text(note.text)
                  .font(.caption2)
                  .foregroundStyle(note.isError ? WorkspaceTheme.alert : WorkspaceTheme.live)
              }
            }
            .padding(.horizontal, WorkspaceTheme.Spacing.x4)
            .padding(.vertical, WorkspaceTheme.Spacing.x3)
          }
        }
      }
    }
    .task {
      await store.refreshCron()
    }
  }
}

// MARK: - Full Migration & Cutover Wizard Sheet

struct WorkspaceImportMigrationSheet: View {
  @ObservedObject var client: CodingWorkspaceClient
  @ObservedObject private var appearance = WorkspaceAppearanceStore.shared
  let onClose: () -> Void

  @State private var selectedSources: Set<String> = Set(CodingHarnessCatalog.allSourceIDs)
  @State private var includeArchived: Bool = true
  @State private var takeoverPaseoNatively: Bool = true
  @State private var importPaseoSchedules: Bool = true
  @State private var showUntransferredSample: Bool = false
  @State private var statusBanner: String? = nil

  static var allSources: [CodingHarnessSource] {
    CodingHarnessCatalog.allSources
  }

  private var visibleSources: [CodingHarnessSource] {
    CodingHarnessCatalog.displaySources(discovered: client.discoveredHarnesses)
  }

  private var isBusy: Bool {
    client.isImporting || client.isTakingOver
  }

  var body: some View {
    VStack(spacing: 0) {
      // Header
      HStack(alignment: .top) {
        VStack(alignment: .leading, spacing: 2) {
          Text("Full Migration & Cutover Wizard")
            .font(.system(size: 16, weight: .semibold))
            .foregroundStyle(appearance.ink)
          Text("Import projects & transcripts across detected harnesses, promote Paseo agents natively, and verify transfer counts.")
            .font(WorkspaceTheme.Typography.caption)
            .foregroundStyle(appearance.muted)
        }
        Spacer(minLength: 10)
        HStack(spacing: 4) {
          Image(systemName: "lock.shield.fill")
            .font(.system(size: 10))
          Text("Read-only")
            .font(.caption2.weight(.semibold))
        }
        .foregroundStyle(appearance.accent)
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(appearance.accentSoft, in: Capsule())
      }
      .padding(.horizontal, 20)
      .padding(.top, 18)
      .padding(.bottom, 12)

      Rectangle().fill(appearance.edge).frame(height: 0.5)

      ScrollView {
        VStack(alignment: .leading, spacing: WorkspaceTheme.Spacing.x4) {
          // Detected Harnesses Grid
          VStack(alignment: .leading, spacing: 8) {
            HStack {
              Text("Detected Harnesses")
                .font(.caption.weight(.semibold))
                .foregroundStyle(appearance.muted)
              Spacer()
              if client.isDiscovering {
                ProgressView().controlSize(.mini)
              }
            }
            LazyVGrid(
              columns: [
                GridItem(.flexible(), spacing: 8),
                GridItem(.flexible(), spacing: 8),
                GridItem(.flexible(), spacing: 8)
              ],
              spacing: 8
            ) {
              ForEach(visibleSources) { src in
                let active = selectedSources.contains(src.id)
                let discovered = client.discoveredHarnesses[src.id]
                let detected = discovered?.detected == true
                Button {
                  if active {
                    selectedSources.remove(src.id)
                  } else {
                    selectedSources.insert(src.id)
                  }
                } label: {
                  HStack(spacing: 5) {
                    Image(systemName: src.icon)
                      .font(.system(size: 11, weight: .semibold))
                    VStack(alignment: .leading, spacing: 1) {
                      Text(src.label)
                        .font(.caption.weight(.semibold))
                        .lineLimit(1)
                      if detected {
                        Text(discovered?.sessionCount.map { "\($0) found" } ?? "Detected")
                          .font(.system(size: 9.5, weight: .medium))
                          .foregroundStyle(appearance.accent)
                          .lineLimit(1)
                      }
                    }
                    Spacer(minLength: 0)
                    if detected {
                      Circle()
                        .fill(appearance.accent)
                        .frame(width: 6, height: 6)
                    }
                  }
                  .padding(.horizontal, 9)
                  .padding(.vertical, 7)
                  .background(active ? appearance.surfaceActive : appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                  .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                      .strokeBorder(active ? appearance.accent.opacity(0.6) : appearance.edge, lineWidth: active ? 1 : 0.5)
                  )
                  .foregroundStyle(active ? appearance.ink : appearance.muted)
                }
                .buttonStyle(.plain)
              }
            }
          }

          // Options + Paseo Native Cutover Controls
          VStack(alignment: .leading, spacing: 8) {
            Toggle("Include archived sessions", isOn: $includeArchived)
              .font(WorkspaceTheme.Typography.secondary)
              .foregroundStyle(appearance.ink)

            Toggle("Take over Paseo agents natively (Claude, Codex, Antigravity)", isOn: $takeoverPaseoNatively)
              .font(WorkspaceTheme.Typography.secondary.weight(.medium))
              .foregroundStyle(appearance.ink)

            Toggle("Import Paseo schedules", isOn: $importPaseoSchedules)
              .font(WorkspaceTheme.Typography.secondary)
              .foregroundStyle(takeoverPaseoNatively ? appearance.inkSecondary : appearance.muted)
              .disabled(!takeoverPaseoNatively)
              .padding(.leading, 18)

            Text("Read-only on Paseo — nothing in ~/.paseo is deleted. Transferred agents run natively in OpenAGI and old Paseo duplicates are automatically hidden.")
              .font(.system(size: 11))
              .foregroundStyle(appearance.muted)
              .fixedSize(horizontal: false, vertical: true)
              .padding(.top, 2)
          }
          .padding(12)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(appearance.surface, in: RoundedRectangle(cornerRadius: WorkspaceTheme.cardRadius, style: .continuous))
          .overlay(RoundedRectangle(cornerRadius: WorkspaceTheme.cardRadius, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))

          // Import Preview Card
          if let preview = client.importPreview {
            VStack(alignment: .leading, spacing: 6) {
              Text("Preview Summary")
                .font(WorkspaceTheme.Typography.caption.weight(.semibold))
                .foregroundStyle(appearance.ink)
              Text(CodingWorkspaceProjection.previewSummaryLine(preview))
                .font(WorkspaceTheme.Typography.caption)
                .foregroundStyle(appearance.muted)
              if !preview.privacy.skippedSecretFiles.isEmpty {
                Text("Skipped secret files: \(preview.privacy.skippedSecretFiles.joined(separator: ", "))")
                  .font(.caption2)
                  .foregroundStyle(appearance.muted)
              }
            }
            .padding(WorkspaceTheme.Spacing.x3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(appearance.surface, in: RoundedRectangle(cornerRadius: WorkspaceTheme.cardRadius, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: WorkspaceTheme.cardRadius, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
          }

          // Last Takeover Result Summary
          if let takeover = client.lastTakeoverResult {
            takeoverResultCard(takeover)
          }

          // Live Transfer Audit Card
          transferAuditCard

          if let banner = statusBanner {
            HStack(spacing: 6) {
              Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 12))
                .foregroundStyle(appearance.accent)
              Text(banner)
                .font(WorkspaceTheme.Typography.caption.weight(.medium))
                .foregroundStyle(appearance.ink)
            }
          }

          if let err = client.errorMessage, !err.isEmpty {
            Text(err)
              .font(WorkspaceTheme.Typography.caption)
              .foregroundStyle(appearance.alert)
              .frame(maxWidth: .infinity, alignment: .leading)
              .padding(8)
              .background(appearance.alert.opacity(0.10), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
          }
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 14)
      }
      .frame(maxHeight: 500)

      Rectangle().fill(appearance.edge).frame(height: 0.5)

      // Footer Actions
      HStack(spacing: 8) {
        Button("Close") { onClose() }

        Spacer()

        Button {
          statusBanner = nil
          Task {
            _ = await client.loadMigrationAudit()
          }
        } label: {
          if client.isAuditingMigration {
            HStack(spacing: 5) {
              ProgressView().controlSize(.mini)
              Text("Verifying…")
            }
          } else {
            Label("Verify Audit", systemImage: "checkmark.shield")
          }
        }
        .buttonStyle(.bordered)
        .disabled(client.isAuditingMigration || isBusy)

        Button("Preview") {
          statusBanner = nil
          Task {
            await client.previewImport(sources: Array(selectedSources).sorted(), includeArchived: includeArchived)
          }
        }
        .buttonStyle(.bordered)
        .disabled(isBusy || selectedSources.isEmpty)

        WorkspaceActionButton(prominent: true, small: false) {
          statusBanner = nil
          Task {
            let importOK = await client.runImport(
              sources: Array(selectedSources).sorted(),
              includeArchived: includeArchived
            )
            if importOK && takeoverPaseoNatively {
              let res = await client.takeoverFromPaseo(
                includeSchedules: importPaseoSchedules,
                includeArchived: includeArchived
              )
              _ = await client.loadMigrationAudit()
              async let fleetRefresh: Void = FleetConsumer.shared.refresh()
              async let hierarchyRefresh: Void = FleetConsumer.shared.loadHierarchy()
              async let cronRefresh: Void = WorkspaceInfraStore.shared.refreshCron()
              _ = await (fleetRefresh, hierarchyRefresh, cronRefresh)
              if let res, res.ok {
                let schedImported = res.schedules?.imported ?? 0
                let deduped = res.suppressedPaseoRefs ?? 0
                statusBanner = "Cutover complete: \(res.promoted) promoted · \(res.alreadyDirect) native · \(schedImported) schedules · \(deduped) duplicates hidden."
              } else {
                statusBanner = "Import completed. Review audit details below."
              }
            } else if importOK {
              _ = await client.loadMigrationAudit()
              statusBanner = "Import completed."
            }
          }
        } label: {
          if client.isTakingOver {
            HStack(spacing: 6) {
              ProgressView().controlSize(.small)
              Text("Taking Over…")
            }
          } else if client.isImporting {
            HStack(spacing: 6) {
              ProgressView().controlSize(.small)
              Text("Importing…")
            }
          } else {
            Label(
              takeoverPaseoNatively ? "Import & Take Over" : "Import Selected",
              systemImage: takeoverPaseoNatively ? "bolt.shield" : "square.and.arrow.down"
            )
          }
        }
        .disabled(isBusy || selectedSources.isEmpty)
      }
      .padding(.horizontal, 20)
      .padding(.vertical, 12)
      .background(appearance.sidebarBg)
    }
    .frame(width: 580)
    .background(appearance.canvas)
    .preferredColorScheme(appearance.resolvedColorScheme)
    .task {
      async let discoverTask: Void = client.discoverHarnesses()
      async let auditTask: PaseoMigrationAudit? = client.loadMigrationAudit()
      _ = await (discoverTask, auditTask)
      for (id, harness) in client.discoveredHarnesses where harness.detected {
        selectedSources.insert(id)
      }
    }
  }

  @ViewBuilder
  private func takeoverResultCard(_ res: PaseoTakeoverResponse) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        Image(systemName: res.ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
          .font(.system(size: 12))
          .foregroundStyle(res.ok ? appearance.accent : appearance.caution)
        Text("Latest Paseo Takeover")
          .font(WorkspaceTheme.Typography.caption.weight(.semibold))
          .foregroundStyle(appearance.ink)
        Spacer()
        if let direct = res.directRunnerEnabled {
          Text(direct ? "Direct Runner Enabled" : "Direct Runner Off")
            .font(.system(size: 10, weight: .medium))
            .foregroundStyle(direct ? appearance.accent : appearance.muted)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(direct ? appearance.accentSoft : appearance.surfaceActive, in: Capsule())
        }
      }
      HStack(spacing: 10) {
        auditCompactPill(label: "Promoted", value: "\(res.promoted)")
        auditCompactPill(label: "Already Native", value: "\(res.alreadyDirect)")
        if let sched = res.schedules {
          auditCompactPill(label: "Schedules", value: "\(sched.imported)/\(sched.found)")
        }
        if let suppressed = res.suppressedPaseoRefs {
          auditCompactPill(label: "Hidden Dupes", value: "\(suppressed)")
        }
      }
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(appearance.surface, in: RoundedRectangle(cornerRadius: WorkspaceTheme.cardRadius, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: WorkspaceTheme.cardRadius, style: .continuous).strokeBorder(appearance.accentBorder, lineWidth: 0.75))
  }

  @ViewBuilder
  private var transferAuditCard: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 6) {
        Image(systemName: "checkmark.shield")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(appearance.inkSecondary)
        Text("Live Transfer Audit")
          .font(WorkspaceTheme.Typography.caption.weight(.semibold))
          .foregroundStyle(appearance.ink)
        Spacer()
        if client.isAuditingMigration {
          ProgressView().controlSize(.mini)
        } else if let audit = client.migrationAudit, let ts = audit.generatedAt.flatMap(FleetWatching.parseDate) {
          Text("Updated \(FleetThreadSummary.ago(ts, now: Date()))")
            .font(.system(size: 10.5))
            .foregroundStyle(appearance.muted)
        }
      }

      if let audit = client.migrationAudit {
        let paseo = audit.paseo
        let openagi = audit.openagi
        let dedupe = audit.deduplication

        HStack(alignment: .top, spacing: 10) {
          // Left: Paseo Source
          VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 5) {
              Text("Paseo")
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(appearance.ink)
              if paseo?.available == false {
                Text("Unavailable")
                  .font(.system(size: 9.5, weight: .medium))
                  .foregroundStyle(appearance.muted)
                  .padding(.horizontal, 5)
                  .padding(.vertical, 1)
                  .background(appearance.surfaceActive, in: Capsule())
              }
            }
            HStack(spacing: 10) {
              auditMetric(value: "\(paseo?.totalAgents ?? 0)", label: "Total")
              auditMetric(value: "\(paseo?.activeAgents ?? 0)", label: "Active")
              auditMetric(value: "\(paseo?.runningAgents ?? 0)", label: "Running")
            }
          }
          .padding(10)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(appearance.canvas, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
          .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))

          Image(systemName: "arrow.right")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(appearance.muted)
            .padding(.top, 22)

          // Right: OpenAGI Destination
          VStack(alignment: .leading, spacing: 6) {
            Text("OpenAGI")
              .font(.system(size: 11.5, weight: .semibold))
              .foregroundStyle(appearance.ink)
            HStack(spacing: 10) {
              auditMetric(value: "\(openagi?.importedFromPaseo ?? 0)", label: "Imported")
              auditMetric(value: "\(openagi?.chatsWithMessages ?? 0)", label: "Transcripts")
              auditMetric(value: "\(openagi?.directOwned ?? 0)", label: "Native Direct", highlight: (openagi?.directOwned ?? 0) > 0)
            }
          }
          .padding(10)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(appearance.canvas, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
          .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
        }

        HStack(spacing: 8) {
          auditCompactPill(
            label: "Suppressed Duplicates",
            value: "\(dedupe?.suppressedPaseoRefs ?? 0)"
          )
          auditCompactPill(
            label: "Schedules Imported",
            value: "\(openagi?.schedulesImported ?? 0)"
          )
          auditCompactPill(
            label: "Native Fleet Threads",
            value: "\(dedupe?.activeNativeFleetThreads ?? 0)"
          )
          Spacer(minLength: 0)
        }

        if let untransferred = audit.untransferredSample, !untransferred.isEmpty {
          VStack(alignment: .leading, spacing: 6) {
            Button {
              withAnimation(.easeInOut(duration: 0.14)) {
                showUntransferredSample.toggle()
              }
            } label: {
              HStack(spacing: 5) {
                Image(systemName: showUntransferredSample ? "chevron.down" : "chevron.right")
                  .font(.system(size: 9.5, weight: .semibold))
                Text("Untransferred sample (\(untransferred.count))")
                  .font(.system(size: 11, weight: .medium))
                Spacer()
              }
              .foregroundStyle(appearance.inkSecondary)
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if showUntransferredSample {
              VStack(alignment: .leading, spacing: 4) {
                ForEach(untransferred) { item in
                  HStack(alignment: .top, spacing: 6) {
                    Text(item.title ?? item.externalId ?? "Session")
                      .font(.system(size: 11, weight: .medium))
                      .foregroundStyle(appearance.ink)
                      .lineLimit(1)
                    if let prov = item.provider, !prov.isEmpty {
                      Text(prov)
                        .font(.system(size: 9.5, design: .monospaced))
                        .foregroundStyle(appearance.muted)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(appearance.surfaceActive, in: Capsule())
                    }
                    Spacer(minLength: 4)
                    if let reason = item.reason, !reason.isEmpty {
                      Text(reason)
                        .font(.system(size: 10.5))
                        .foregroundStyle(appearance.muted)
                        .lineLimit(1)
                    }
                  }
                  .padding(.horizontal, 8)
                  .padding(.vertical, 4)
                  .background(appearance.canvas, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                  .overlay(RoundedRectangle(cornerRadius: 5, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
                }
              }
            }
          }
          .padding(.top, 2)
        }
      } else if client.isAuditingMigration {
        Text("Checking Paseo and OpenAGI session counts…")
          .font(WorkspaceTheme.Typography.caption)
          .foregroundStyle(appearance.muted)
      } else {
        Text("Click Verify Audit to compare Paseo agents against native OpenAGI transcripts and schedules.")
          .font(WorkspaceTheme.Typography.caption)
          .foregroundStyle(appearance.muted)
      }
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(appearance.surface, in: RoundedRectangle(cornerRadius: WorkspaceTheme.cardRadius, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: WorkspaceTheme.cardRadius, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
  }

  private func auditMetric(value: String, label: String, highlight: Bool = false) -> some View {
    VStack(alignment: .leading, spacing: 1) {
      Text(value)
        .font(.system(size: 15, weight: .bold).monospacedDigit())
        .foregroundStyle(highlight ? appearance.accent : appearance.ink)
      Text(label)
        .font(.system(size: 10))
        .foregroundStyle(appearance.muted)
        .lineLimit(1)
    }
  }

  private func auditCompactPill(label: String, value: String) -> some View {
    HStack(spacing: 4) {
      Text(label)
        .font(.system(size: 10.5))
        .foregroundStyle(appearance.muted)
      Text(value)
        .font(.system(size: 10.5, weight: .semibold).monospacedDigit())
        .foregroundStyle(appearance.ink)
    }
    .padding(.horizontal, 7)
    .padding(.vertical, 3)
    .background(appearance.canvas, in: Capsule())
    .overlay(Capsule().strokeBorder(appearance.edge, lineWidth: 0.5))
  }
}
