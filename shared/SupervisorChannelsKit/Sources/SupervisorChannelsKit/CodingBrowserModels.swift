import Foundation

/// Control state machine for Unified Coding Workspace browser sessions (Slice 5).
public enum CodingBrowserControlMode: String, Codable, Hashable, CaseIterable, Sendable {
    case agentControl = "agent_control"
    case humanControl = "human_control"
    case humanPrivateLogin = "human_private_login"
    case revoked = "revoked"

    public var displayLabel: String {
        switch self {
        case .agentControl: return "Agent Control"
        case .humanControl: return "Human Control"
        case .humanPrivateLogin: return "Private Login"
        case .revoked: return "Revoked"
        }
    }

    public var symbolName: String {
        switch self {
        case .agentControl: return "cpu"
        case .humanControl: return "hand.tap.fill"
        case .humanPrivateLogin: return "lock.shield.fill"
        case .revoked: return "xmark.shield.fill"
        }
    }

    public var isHumanInteractive: Bool {
        self == .humanControl || self == .humanPrivateLogin
    }
}

public struct CodingBrowserSession: Codable, Hashable, Identifiable, Sendable {
    public let sessionId: String
    public let chatId: String?
    public let projectId: String?
    public let ownerId: String?
    public let agentId: String?
    public let profileKind: String
    public let profileId: String?
    public let engineKind: String?
    public let controlMode: CodingBrowserControlMode
    public let fencingToken: Int
    public let origin: String?
    public let url: String?
    public let title: String?
    public let previewOrigin: String?
    public let previewPath: String?
    public let streamPath: String?
    public let createdAt: String?
    public let updatedAt: String?
    public let revokedAt: String?

    public var id: String { sessionId }

    public init(
        sessionId: String,
        chatId: String? = nil,
        projectId: String? = nil,
        ownerId: String? = nil,
        agentId: String? = nil,
        profileKind: String = "ephemeral_qa",
        profileId: String? = nil,
        engineKind: String? = nil,
        controlMode: CodingBrowserControlMode = .agentControl,
        fencingToken: Int = 1,
        origin: String? = nil,
        url: String? = nil,
        title: String? = nil,
        previewOrigin: String? = nil,
        previewPath: String? = nil,
        streamPath: String? = nil,
        createdAt: String? = nil,
        updatedAt: String? = nil,
        revokedAt: String? = nil
    ) {
        self.sessionId = sessionId
        self.chatId = chatId
        self.projectId = projectId
        self.ownerId = ownerId
        self.agentId = agentId
        self.profileKind = profileKind
        self.profileId = profileId
        self.engineKind = engineKind
        self.controlMode = controlMode
        self.fencingToken = fencingToken
        self.origin = origin
        self.url = url
        self.title = title
        self.previewOrigin = previewOrigin
        self.previewPath = previewPath
        self.streamPath = streamPath
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.revokedAt = revokedAt
    }

    private enum CodingKeys: String, CodingKey {
        case sessionId, chatId, projectId, ownerId, agentId, profileKind, profileId
        case engineKind, controlMode, fencingToken, origin, url, title
        case previewOrigin, previewPath, streamPath, createdAt, updatedAt, revokedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = try c.decode(String.self, forKey: .sessionId)
        chatId = try? c.decodeIfPresent(String.self, forKey: .chatId)
        projectId = try? c.decodeIfPresent(String.self, forKey: .projectId)
        ownerId = try? c.decodeIfPresent(String.self, forKey: .ownerId)
        agentId = try? c.decodeIfPresent(String.self, forKey: .agentId)
        profileKind = (try? c.decodeIfPresent(String.self, forKey: .profileKind)) ?? "ephemeral_qa"
        profileId = try? c.decodeIfPresent(String.self, forKey: .profileId)
        engineKind = try? c.decodeIfPresent(String.self, forKey: .engineKind)
        controlMode = (try? c.decodeIfPresent(CodingBrowserControlMode.self, forKey: .controlMode)) ?? .agentControl
        fencingToken = (try? c.decodeIfPresent(Int.self, forKey: .fencingToken)) ?? 0
        origin = try? c.decodeIfPresent(String.self, forKey: .origin)
        url = try? c.decodeIfPresent(String.self, forKey: .url)
        title = try? c.decodeIfPresent(String.self, forKey: .title)
        previewOrigin = try? c.decodeIfPresent(String.self, forKey: .previewOrigin)
        previewPath = try? c.decodeIfPresent(String.self, forKey: .previewPath)
        streamPath = try? c.decodeIfPresent(String.self, forKey: .streamPath)
        createdAt = try? c.decodeIfPresent(String.self, forKey: .createdAt)
        updatedAt = try? c.decodeIfPresent(String.self, forKey: .updatedAt)
        revokedAt = try? c.decodeIfPresent(String.self, forKey: .revokedAt)
    }
}

public struct CodingBrowserProfile: Codable, Hashable, Identifiable, Sendable {
    public let profileId: String
    public let kind: String
    public let label: String
    public let ownerId: String
    public let projectId: String
    public let allowedOrigins: [String]
    public let eligibleAgents: [String]
    public let status: String
    public let expiresAt: String?
    public let revokedAt: String?
    public let loggedOutAt: String?
    public let wiped: Bool

    public var id: String { profileId }

    public var isActive: Bool {
        status == "active" && !wiped
    }

    public init(
        profileId: String,
        kind: String = "owner_authorized",
        label: String? = nil,
        ownerId: String = "owner",
        projectId: String,
        allowedOrigins: [String] = [],
        eligibleAgents: [String] = [],
        status: String = "active",
        expiresAt: String? = nil,
        revokedAt: String? = nil,
        loggedOutAt: String? = nil,
        wiped: Bool = false
    ) {
        self.profileId = profileId
        self.kind = kind
        self.label = label ?? profileId
        self.ownerId = ownerId
        self.projectId = projectId
        self.allowedOrigins = allowedOrigins
        self.eligibleAgents = eligibleAgents
        self.status = status
        self.expiresAt = expiresAt
        self.revokedAt = revokedAt
        self.loggedOutAt = loggedOutAt
        self.wiped = wiped
    }

    private enum CodingKeys: String, CodingKey {
        case profileId, kind, label, ownerId, projectId, allowedOrigins, eligibleAgents
        case status, expiresAt, revokedAt, loggedOutAt, wiped
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        profileId = try c.decode(String.self, forKey: .profileId)
        kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? "owner_authorized"
        label = (try? c.decodeIfPresent(String.self, forKey: .label)) ?? profileId
        ownerId = (try? c.decodeIfPresent(String.self, forKey: .ownerId)) ?? "owner"
        projectId = (try? c.decodeIfPresent(String.self, forKey: .projectId)) ?? ""
        allowedOrigins = (try? c.decodeIfPresent([String].self, forKey: .allowedOrigins)) ?? []
        eligibleAgents = (try? c.decodeIfPresent([String].self, forKey: .eligibleAgents)) ?? []
        status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? "active"
        expiresAt = try? c.decodeIfPresent(String.self, forKey: .expiresAt)
        revokedAt = try? c.decodeIfPresent(String.self, forKey: .revokedAt)
        loggedOutAt = try? c.decodeIfPresent(String.self, forKey: .loggedOutAt)
        wiped = (try? c.decodeIfPresent(Bool.self, forKey: .wiped)) ?? false
    }
}

public struct CodingBrowserSessionsResponse: Codable, Sendable {
    public let sessions: [CodingBrowserSession]
}

public struct CodingBrowserSessionResponse: Codable, Sendable {
    public let session: CodingBrowserSession
}

public struct CodingBrowserHandbackEvent: Codable, Hashable, Sendable {
    public let op: String
    public let origin: String?
    public let title: String?
    public let fencingToken: Int?
}

public struct CodingBrowserHandbackResponse: Codable, Sendable {
    public let session: CodingBrowserSession
    public let event: CodingBrowserHandbackEvent?
}

public struct CodingBrowserProfilesResponse: Codable, Sendable {
    public let profiles: [CodingBrowserProfile]
}

public struct CodingBrowserProfileActionResponse: Codable, Sendable {
    public let ok: Bool
    public let profile: CodingBrowserProfile?
    public let closedContexts: Int?
    public let deletedUserData: Bool?
}

public struct CodingBrowserStreamMessage: Codable, Sendable {
    public let type: String
    public let mimeType: String?
    public let dataBase64: String?
    public let width: Int?
    public let height: Int?
    public let session: CodingBrowserSession?
    public let message: String?
}
