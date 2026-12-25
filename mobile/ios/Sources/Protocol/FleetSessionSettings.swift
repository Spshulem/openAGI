import Foundation

// Per-session coding agent settings exposed by
// GET/POST /fleet/api/threads/:key/settings (src/fleet/paseo-settings.js).
// Decoded leniently so older hubs or partial provider metadata degrade cleanly.

public struct FleetSessionSettingChoice: Decodable, Sendable, Equatable, Identifiable {
    public var id: String
    public var label: String
    public var description: String?
    public var selectable: Bool
    public var thinkingOptions: [FleetSessionSettingChoice]

    public init(
        id: String,
        label: String,
        description: String? = nil,
        selectable: Bool = true,
        thinkingOptions: [FleetSessionSettingChoice] = []
    ) {
        self.id = id
        self.label = label
        self.description = description
        self.selectable = selectable
        self.thinkingOptions = thinkingOptions
    }

    private enum CodingKeys: String, CodingKey {
        case id, label, description, selectable, thinkingOptions
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let decodedID = c.lenient(String.self, .id) ?? ""
        id = decodedID
        let rawLabel = c.lenient(String.self, .label)?.trimmingCharacters(in: .whitespacesAndNewlines)
        label = (rawLabel?.isEmpty == false ? rawLabel! : decodedID)
        description = c.lenient(String.self, .description)
        selectable = c.lenient(Bool.self, .selectable) ?? true
        thinkingOptions = c.lenientList(FleetSessionSettingChoice.self, .thinkingOptions)
    }
}

public struct FleetSessionSettingsCurrent: Decodable, Sendable, Equatable {
    public var model: String?
    public var reasoningEffort: String?
    public var permissions: String?
    public var serviceTier: String?

    public init(
        model: String? = nil,
        reasoningEffort: String? = nil,
        permissions: String? = nil,
        serviceTier: String? = nil
    ) {
        self.model = model
        self.reasoningEffort = reasoningEffort
        self.permissions = permissions
        self.serviceTier = serviceTier
    }

    private enum CodingKeys: String, CodingKey {
        case model, reasoningEffort, permissions, serviceTier
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        model = c.lenient(String.self, .model)
        reasoningEffort = c.lenient(String.self, .reasoningEffort)
        permissions = c.lenient(String.self, .permissions)
        serviceTier = c.lenient(String.self, .serviceTier)
    }
}

public struct FleetSessionSettingsSupported: Decodable, Sendable, Equatable {
    public var model: [FleetSessionSettingChoice]
    public var reasoningEffort: [FleetSessionSettingChoice]
    public var permissions: [FleetSessionSettingChoice]
    public var serviceTier: [FleetSessionSettingChoice]

    public init(
        model: [FleetSessionSettingChoice] = [],
        reasoningEffort: [FleetSessionSettingChoice] = [],
        permissions: [FleetSessionSettingChoice] = [],
        serviceTier: [FleetSessionSettingChoice] = []
    ) {
        self.model = model
        self.reasoningEffort = reasoningEffort
        self.permissions = permissions
        self.serviceTier = serviceTier
    }

    private enum CodingKeys: String, CodingKey {
        case model, reasoningEffort, permissions, serviceTier
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        model = c.lenientList(FleetSessionSettingChoice.self, .model).filter { !$0.id.isEmpty }
        reasoningEffort = c.lenientList(FleetSessionSettingChoice.self, .reasoningEffort).filter { !$0.id.isEmpty }
        permissions = c.lenientList(FleetSessionSettingChoice.self, .permissions).filter { !$0.id.isEmpty }
        serviceTier = c.lenientList(FleetSessionSettingChoice.self, .serviceTier).filter { !$0.id.isEmpty }
    }
}

public struct FleetSessionSettings: Decodable, Sendable, Equatable {
    public var status: String
    public var provider: String?
    public var serverId: String?
    public var agentId: String?
    public var targetFingerprint: String?
    public var authoritative: Bool
    public var current: FleetSessionSettingsCurrent
    public var supported: FleetSessionSettingsSupported
    public var unavailable: [String: String]
    public var pendingPermissionCount: Int
    public var takesEffect: String?
    public var catalogError: String?
    public var retryable: Bool?

    public var isBusy: Bool { status.lowercased() == "busy" }
    public var hasPendingPermissions: Bool { status.lowercased() == "pending" || pendingPermissionCount > 0 }
    public var canMutate: Bool { !isBusy && !hasPendingPermissions }

    public init(
        status: String = "ready",
        provider: String? = nil,
        serverId: String? = nil,
        agentId: String? = nil,
        targetFingerprint: String? = nil,
        authoritative: Bool = true,
        current: FleetSessionSettingsCurrent = FleetSessionSettingsCurrent(),
        supported: FleetSessionSettingsSupported = FleetSessionSettingsSupported(),
        unavailable: [String: String] = [:],
        pendingPermissionCount: Int = 0,
        takesEffect: String? = nil,
        catalogError: String? = nil,
        retryable: Bool? = nil
    ) {
        self.status = status
        self.provider = provider
        self.serverId = serverId
        self.agentId = agentId
        self.targetFingerprint = targetFingerprint
        self.authoritative = authoritative
        self.current = current
        self.supported = supported
        self.unavailable = unavailable
        self.pendingPermissionCount = pendingPermissionCount
        self.takesEffect = takesEffect
        self.catalogError = catalogError
        self.retryable = retryable
    }

    private enum CodingKeys: String, CodingKey {
        case status, provider, serverId, agentId, targetFingerprint, authoritative
        case current, supported, unavailable, pendingPermissionCount, takesEffect
        case catalogError, retryable
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        status = c.lenient(String.self, .status) ?? "ready"
        provider = c.lenient(String.self, .provider)
        serverId = c.lenient(String.self, .serverId)
        agentId = c.lenient(String.self, .agentId)
        targetFingerprint = c.lenient(String.self, .targetFingerprint)
        authoritative = c.lenient(Bool.self, .authoritative) ?? false
        current = c.lenient(FleetSessionSettingsCurrent.self, .current) ?? FleetSessionSettingsCurrent()
        supported = c.lenient(FleetSessionSettingsSupported.self, .supported) ?? FleetSessionSettingsSupported()
        unavailable = c.lenient([String: String].self, .unavailable) ?? [:]
        pendingPermissionCount = c.lenient(Int.self, .pendingPermissionCount) ?? 0
        takesEffect = c.lenient(String.self, .takesEffect)
        catalogError = c.lenient(String.self, .catalogError)
        retryable = c.lenient(Bool.self, .retryable)
    }
}

public struct FleetSessionSettingsResponse: Decodable, Sendable, Equatable {
    public var settings: FleetSessionSettings?
    public var detail: String?

    public init(settings: FleetSessionSettings? = nil, detail: String? = nil) {
        self.settings = settings
        self.detail = detail
    }

    private enum CodingKeys: String, CodingKey { case settings, detail }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        settings = c.lenient(FleetSessionSettings.self, .settings)
        detail = c.lenient(String.self, .detail)
    }
}

public struct FleetSessionSettingsUpdate: Sendable, Equatable {
    public var model: String?
    public var reasoningEffort: String?
    public var permissions: String?
    public var serviceTier: String?
    public var targetFingerprint: String?

    public init(
        model: String? = nil,
        reasoningEffort: String? = nil,
        permissions: String? = nil,
        serviceTier: String? = nil,
        targetFingerprint: String? = nil
    ) {
        self.model = model
        self.reasoningEffort = reasoningEffort
        self.permissions = permissions
        self.serviceTier = serviceTier
        self.targetFingerprint = targetFingerprint
    }

    public var isEmpty: Bool {
        model == nil && reasoningEffort == nil && permissions == nil && serviceTier == nil
    }
}

public enum FleetSessionSettingsFormat {
    public static func shortModelLabel(
        _ raw: String?,
        choices: [FleetSessionSettingChoice] = []
    ) -> String {
        guard let id = trimmed(raw) else { return "Model" }
        if let match = choices.first(where: { $0.id == id }) {
            return compactModelName(match.label)
        }
        return compactModelName(id)
    }

    public static func effortLabel(
        _ raw: String?,
        choices: [FleetSessionSettingChoice] = []
    ) -> String {
        guard let id = trimmed(raw) else { return "Effort" }
        let lower = id.lowercased()
        switch lower {
        case "low", "minimal", "off", "none":
            return "Low"
        case "medium", "med", "default", "balanced", "normal":
            return "Medium"
        case "high":
            return "High"
        case "xhigh", "max", "very_high", "very-high":
            return "High+"
        default:
            if let match = choices.first(where: { $0.id == id }) {
                return match.label
            }
            return id.prefix(1).uppercased() + id.dropFirst()
        }
    }

    public static func permissionLabel(
        _ raw: String?,
        choices: [FleetSessionSettingChoice] = []
    ) -> String {
        guard let id = trimmed(raw) else { return "Access" }
        let lower = id.lowercased()
        if lower.contains("full") || lower.contains("bypass") || lower.contains("yolo") || lower.contains("unrestricted") {
            return "Full access"
        }
        if lower == "plan" || lower.contains("read-only") || lower.contains("readonly") || lower.contains("plan") {
            return "Plan"
        }
        if lower == "auto" || lower.contains("accept") || lower.contains("auto") || lower.contains("workspace-write") {
            return "Auto"
        }
        if lower == "ask" || lower == "default" || lower.contains("prompt") || lower.contains("manual") || lower.contains("confirm") {
            return "Ask"
        }
        if let match = choices.first(where: { $0.id == id }) {
            return match.label
        }
        return id.replacingOccurrences(of: "-", with: " ")
            .replacingOccurrences(of: "_", with: " ")
            .capitalized
    }

    public static func serviceTierLabel(
        _ raw: String?,
        choices: [FleetSessionSettingChoice] = []
    ) -> String {
        guard let id = trimmed(raw) else { return "Speed" }
        switch id.lowercased() {
        case "default", "normal": return "Normal"
        case "flex": return "Flex"
        case "priority", "fast": return "Fast"
        case "ultrafast", "ultra-fast", "ultra": return "Ultrafast"
        default:
            if let match = choices.first(where: { $0.id == id }) { return match.label }
            return id.replacingOccurrences(of: "_", with: " ")
                .replacingOccurrences(of: "-", with: " ")
                .capitalized
        }
    }

    public static func permissionSymbol(_ raw: String?) -> String {
        let label = permissionLabel(raw).lowercased()
        if label.contains("full") { return "lock.open" }
        if label.contains("plan") { return "map" }
        if label.contains("auto") { return "bolt.shield" }
        return "hand.raised"
    }

    public static func displayChoiceLabel(_ choice: FleetSessionSettingChoice, kind: String) -> String {
        switch kind {
        case "effort":
            return effortLabel(choice.id, choices: [choice])
        case "permissions":
            return permissionLabel(choice.id, choices: [choice])
        case "serviceTier":
            return serviceTierLabel(choice.id, choices: [choice])
        default:
            return compactModelName(choice.label)
        }
    }

    private static func compactModelName(_ raw: String) -> String {
        var value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if let slash = value.lastIndex(of: "/"), slash < value.index(before: value.endIndex) {
            value = String(value[value.index(after: slash)...])
        }
        value = value.replacingOccurrences(of: "claude-", with: "")
        if value.count > 22 {
            return String(value.prefix(21)) + "…"
        }
        return value
    }

    private static func trimmed(_ raw: String?) -> String? {
        guard let v = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty else { return nil }
        return v
    }
}
