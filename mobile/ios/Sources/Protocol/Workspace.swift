import Foundation

// The phone's workspace screens: GET/POST /settings/models and the
// /workspace/* routes (src/hosted-interface.js). Keys are write-only; the
// daemon only ever says whether one is set.

public struct ModelSettings: Decodable, Sendable, Equatable {
    public struct Active: Decodable, Sendable, Equatable {
        public let provider: String?
        public let model: String?
        public let offlineFallback: Bool?
        public var fallbacks: [String]? = nil

        public var usesCodexPlan: Bool {
            provider == "codex-cli" || provider == "chatgpt"
        }
    }
    public struct KeyProvider: Decodable, Sendable, Equatable {
        public let configured: Bool
        public let model: String?
        public var source: String? = nil
        public var models: [String]? = nil
        public var issue: String? = nil
    }
    public struct OnDevice: Decodable, Sendable, Equatable {
        public let available: Bool
        public let connected: Bool?
    }
    public struct ChatGPT: Decodable, Sendable, Equatable {
        public let signedIn: Bool
        public let email: String?
    }
    public struct CliProvider: Decodable, Sendable, Equatable {
        public struct Choice: Decodable, Sendable, Equatable, Identifiable {
            public let id: String
            public let label: String?
        }
        public let available: Bool
        public let model: String?
        public let models: [Choice]

        public init(available: Bool, model: String? = nil) {
            self.available = available
            self.model = model
            models = []
        }

        private enum CodingKeys: CodingKey { case available, model, models }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            available = c.lenient(Bool.self, .available) ?? false
            model = c.lenient(String.self, .model)
            models = c.lenientList(Choice.self, .models)
        }

        // Preserve a manual pin with an older hub but never mix proxy-only
        // models into the subscription choices.
        public func choices(defaultID: String, defaultLabel: String) -> [Choice] {
            guard available else { return [] }
            var seen = Set<String>()
            var result: [Choice] = []
            func add(_ raw: String?, label: String?) {
                guard let id = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !id.isEmpty, seen.insert(id).inserted else { return }
                result.append(Choice(id: id, label: label))
            }
            add(defaultID, label: defaultLabel)
            for choice in models { add(choice.id, label: choice.label) }
            add(model, label: nil)
            return result
        }
    }
    public struct Providers: Decodable, Sendable, Equatable {
        public let anthropic: KeyProvider
        public let openai: KeyProvider
        public let onDevice: OnDevice?
        public let chatgpt: ChatGPT?
        public let claudeCli: CliProvider?
        public let codexCli: CliProvider?
        public var antigravityCli: CliProvider? = nil

        public init(anthropic: KeyProvider, openai: KeyProvider, onDevice: OnDevice? = nil,
                    chatgpt: ChatGPT? = nil, claudeCli: CliProvider? = nil, codexCli: CliProvider? = nil) {
            self.anthropic = anthropic
            self.openai = openai
            self.onDevice = onDevice
            self.chatgpt = chatgpt
            self.claudeCli = claudeCli
            self.codexCli = codexCli
        }
    }
    public let preference: String
    public let active: Active
    public let providers: Providers
    public let wordOfModel: Bool?

    public init(preference: String, active: Active, providers: Providers, wordOfModel: Bool? = nil) {
        self.preference = preference
        self.active = active
        self.providers = providers
        self.wordOfModel = wordOfModel
    }

    // A stored key for a different provider does not make the selected model
    // usable. Phones without a local model need an active cloud provider.
    public var hasUsableCloudModel: Bool {
        switch active.provider {
        case "anthropic": providers.anthropic.configured
        case "claude-cli": providers.claudeCli?.available == true
        case "openai": providers.openai.configured
        case "codex-cli": providers.codexCli?.available == true
        case "chatgpt": providers.chatgpt?.signedIn == true
        default: false
        }
    }
}

// The load balancer is the source of truth for subscription-backed model
// availability. Keep this mapping in the protocol layer so the Supervisor
// picker and the full Model settings screen present the same live catalog.
public enum LiveModelCatalog {
    private static func poolID(for provider: String) -> String? {
        switch provider {
        case "claude", "claude-cli", "anthropic": return "claude"
        case "codex", "codex-cli", "openai", "chatgpt": return "codex"
        case "antigravity": return "antigravity"
        default: return nil
        }
    }

    public static func models(in status: LoadBalancerStatus?, for provider: String) -> [String] {
        guard let poolID = poolID(for: provider),
              let pool = status?.providers.first(where: { $0.id.caseInsensitiveCompare(poolID) == .orderedSame }) else {
            return []
        }
        var seen = Set<String>()
        return pool.models.filter { seen.insert($0).inserted }
    }

    public static func pool(in status: LoadBalancerStatus?, for provider: String) -> LoadBalancerProviderPool? {
        guard let poolID = poolID(for: provider) else { return nil }
        return status?.providers.first { $0.id.caseInsensitiveCompare(poolID) == .orderedSame }
    }

    // An explicit (even empty) hub catalog wins over a different fleet
    // computer's list. Only older hubs need the fleet fallback.
    public static func choices(_ account: ModelSettings.KeyProvider?, in status: LoadBalancerStatus?, pool: String) -> [String] {
        var seen = Set<String>()
        return (account?.models ?? models(in: status, for: pool)).filter { !$0.isEmpty && seen.insert($0).inserted }
    }

    public static func label(for model: String) -> String {
        let id = model.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !id.isEmpty else { return "Model" }
        let parts = id.replacingOccurrences(of: "_", with: "-")
            .split(separator: "-").map(String.init)
        guard let first = parts.first?.lowercased(), parts.count > 1 else { return id }
        if first == "gpt" {
            var numeric: [String] = []
            for token in parts.dropFirst() where token.split(separator: ".").allSatisfy({ $0.allSatisfy({ $0.isNumber }) }) {
                numeric.append(token)
            }
            let version = numeric.joined(separator: ".")
            let variant = parts.dropFirst(1 + numeric.count).joined(separator: " ").capitalized
            return variant.isEmpty ? "GPT-\(version)" : "GPT-\(version) \(variant)"
        }
        if first == "claude" {
            let rest = Array(parts.dropFirst())
            var out: [String] = ["Claude"]
            var idx = 0
            while idx < rest.count {
                let token = rest[idx]
                if !token.isEmpty, token.allSatisfy({ $0.isNumber }) {
                    var nums = [token]
                    while idx + 1 < rest.count, !rest[idx + 1].isEmpty, rest[idx + 1].allSatisfy({ $0.isNumber }), rest[idx + 1].count <= 2 {
                        idx += 1
                        nums.append(rest[idx])
                    }
                    out.append(nums.joined(separator: "."))
                } else {
                    out.append(token.capitalized)
                }
                idx += 1
            }
            return out.joined(separator: " ")
        }
        if first == "gemini" {
            return (["Gemini"] + parts.dropFirst().map { $0.capitalized }).joined(separator: " ")
        }
        return parts.map { $0.capitalized }.joined(separator: " ")
    }

    // A live load-balancer pool is reached through the provider API shape on
    // the paired hub. It is not the phone's local `codex` or `claude` binary:
    // Codex pool models use the OpenAI-compatible proxy and Claude pool
    // models use the Anthropic-compatible proxy. Antigravity has no equivalent
    // settings route yet, so it remains visible as fleet-only until a direct
    // transport is available.
    public static func settingsUpdate(for model: String, pool: String, source: String? = nil) -> ModelSettingsUpdate? {
        let model = model.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !model.isEmpty else { return nil }
        switch pool.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "claude": return ModelSettingsUpdate(preference: "anthropic", modelSource: source, anthropicModel: model)
        case "codex": return ModelSettingsUpdate(preference: "openai", modelSource: source, openaiModel: model)
        default: return nil
        }
    }

    public static func isSelected(_ settings: ModelSettings?, model: String, pool: String) -> Bool {
        guard let settings, let update = settingsUpdate(for: model, pool: pool) else { return false }
        switch update.preference {
        case "anthropic":
            return settings.active.provider == "anthropic" && settings.active.model == update.anthropicModel
        case "openai":
            return settings.active.provider == "openai" && settings.active.model == update.openaiModel
        default:
            return false
        }
    }
}

public struct ModelSettingsUpdate: Encodable, Sendable, Equatable {
    // A successful HTTP response alone doesn't establish that a model switch took.
    // CLI aliases are saved as aliases even when the active runtime reports a resolved name.
    public func unconfirmedSelection(in saved: ModelSettings) -> String? {
        switch preference {
        case "codex-cli": return codexCliModel == saved.providers.codexCli?.model ? nil : codexCliModel
        case "claude-cli": return claudeCliModel == saved.providers.claudeCli?.model ? nil : claudeCliModel
        case "openai": return openaiModel == saved.active.model ? nil : openaiModel
        case "anthropic": return anthropicModel == saved.active.model ? nil : anthropicModel
        default: return nil
        }
    }

    public var modelSource: String?
    public var preference: String?
    public var anthropicKey: String?
    public var openaiKey: String?
    public var anthropicModel: String?
    public var openaiModel: String?
    public var claudeCliModel: String?
    public var codexCliModel: String?
    public var apiFallback: String?
    public var wordOfModel: Bool?
    public var clear: [String]?

    public init(preference: String? = nil, modelSource: String? = nil, anthropicKey: String? = nil, openaiKey: String? = nil,
                anthropicModel: String? = nil, openaiModel: String? = nil,
                claudeCliModel: String? = nil, codexCliModel: String? = nil,
                apiFallback: String? = nil, wordOfModel: Bool? = nil, clear: [String]? = nil) {
        self.preference = preference
        self.modelSource = modelSource
        self.anthropicKey = anthropicKey
        self.openaiKey = openaiKey
        self.anthropicModel = anthropicModel
        self.openaiModel = openaiModel
        self.claudeCliModel = claudeCliModel
        self.codexCliModel = codexCliModel
        self.apiFallback = apiFallback
        self.wordOfModel = wordOfModel
        self.clear = clear
    }
}

public struct ModelTestResult: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let provider: String?
    public let model: String?
    public let text: String?
    public let message: String?
}

public struct BudgetStatus: Decodable, Sendable, Equatable {
    public let today: String
    public let timeZone: String?
    public let dailyUsdLimit: Double
    public let bonusUsdToday: Double?
    public let effectiveLimitUsd: Double?
    public let spentUsd: Double
    public let remainingUsd: Double
    public let exceeded: Bool?
    public let calls: Int

    public var effectiveLimit: Double {
        effectiveLimitUsd ?? (dailyUsdLimit + (bonusUsdToday ?? 0))
    }

    public var isExceeded: Bool {
        exceeded ?? (spentUsd >= effectiveLimit)
    }
}

public struct BudgetUpdate: Encodable, Sendable, Equatable {
    public var dailyUsdLimit: Double?
    public var addUsdToday: Double?
    public var resetTodayBonus: Bool?
    public var timeZone: String?

    public init(dailyUsdLimit: Double? = nil, addUsdToday: Double? = nil, resetTodayBonus: Bool? = nil, timeZone: String? = nil) {
        self.dailyUsdLimit = dailyUsdLimit
        self.addUsdToday = addUsdToday
        self.resetTodayBonus = resetTodayBonus
        self.timeZone = timeZone
    }
}

public struct PersonaDocument: Decodable, Sendable, Equatable {
    public let markdown: String
    public let name: String?
}

public struct SkillSummary: Decodable, Sendable, Equatable, Identifiable {
    public let name: String
    public let description: String
    public let editable: Bool
    public var id: String { name }
}

public struct SkillDetail: Decodable, Sendable, Equatable {
    public let name: String
    public let description: String
    public let instructions: String
    public let editable: Bool
}

public struct ScheduledJob: Decodable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let enabled: Bool
    public let dailyAt: String?
    public let intervalMs: Double?
    public let nextRunAt: String?
    public let lastRunAt: String?

    // "Daily at 08:00", "Every 15 min"
    public var scheduleLabel: String {
        if let dailyAt { return "Daily at \(dailyAt)" }
        guard let intervalMs, intervalMs > 0 else { return "On demand" }
        let minutes = Int(intervalMs / 60_000)
        if minutes < 60 { return "Every \(max(minutes, 1)) min" }
        let hours = minutes / 60
        return hours == 1 ? "Every hour" : "Every \(hours) hours"
    }
}

// A skill name the daemon accepts: lowercase letters, digits and dashes.
public enum SkillName {
    public static func slug(_ text: String) -> String {
        let lowered = text.lowercased().map { $0.isLetter || $0.isNumber ? String($0) : "-" }.joined()
        let collapsed = lowered.split(separator: "-", omittingEmptySubsequences: true).joined(separator: "-")
        return String(collapsed.prefix(63))
    }
}

// Older hubs return the full scheduler envelope as a user message.
// Keep its original text for history and copy; only abbreviate the view.
enum ScheduledMessageDisplay {
    private static let header = try? NSRegularExpression(
        pattern: #"^\s*(?:<paseo-system\b[^>]*>\s*)?(?:Schedule "([^"\r\n]{1,256})" fired \(id=[\w-]+, run=[\w-]+\)\.(?=\s|$)|\[Scheduled run "([^"\r\n]{1,256})", [^\r\n]*\. Now: [^\r\n]*Do the task now and reply with the result\.\])"#
    )

    static func label(_ raw: String) -> String? {
        let start = String(raw.prefix(1024)) as NSString
        guard let m = header?.firstMatch(in: start as String, range: NSRange(location: 0, length: start.length)) else { return nil }
        let name = start.substring(with: m.range(at: m.range(at: 1).location == NSNotFound ? 2 : 1))
        return "Scheduled run · " + (name.count > 80 ? String(name.prefix(79)) + "…" : name)
    }
}
