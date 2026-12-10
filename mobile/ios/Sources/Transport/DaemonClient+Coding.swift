import Foundation
import SupervisorChannelsKit

extension DaemonClient {
    public func codingProjects(includeArchived: Bool = true) async throws -> [CodingProject] {
        let req = try authorizedRequest(
            path: "/coding/api/projects",
            method: "GET",
            queryItems: [URLQueryItem(name: "includeArchived", value: includeArchived ? "1" : "0")]
        )
        let (data, _) = try await perform(req)
        return try Self.decodeJSON(CodingProjectsResponse.self, from: data).projects
    }

    public func codingChats(
        projectId: String? = nil,
        includeArchived: Bool = true,
        limit: Int = 200
    ) async throws -> [CodingChat] {
        var items = [
            URLQueryItem(name: "includeArchived", value: includeArchived ? "1" : "0"),
            URLQueryItem(name: "limit", value: String(limit))
        ]
        if let projectId { items.append(URLQueryItem(name: "projectId", value: projectId)) }
        let req = try authorizedRequest(path: "/coding/api/chats", method: "GET", queryItems: items)
        let (data, _) = try await perform(req)
        return try Self.decodeJSON(CodingChatsResponse.self, from: data).chats
    }

    public func codingChat(chatId: String) async throws -> CodingChat {
        let req = try authorizedRequest(path: "/coding/api/chats/\(chatId)", method: "GET")
        let (data, _) = try await perform(req)
        return try Self.decodeJSON(CodingChatDetailResponse.self, from: data).chat
    }

    public func codingChatEvents(
        chatId: String,
        beforeSeq: Int? = nil,
        afterSeq: Int? = nil,
        limit: Int = 40
    ) async throws -> CodingEventsResponse {
        var items = [URLQueryItem(name: "limit", value: String(limit))]
        if let beforeSeq { items.append(URLQueryItem(name: "beforeSeq", value: String(beforeSeq))) }
        if let afterSeq { items.append(URLQueryItem(name: "afterSeq", value: String(afterSeq))) }
        let req = try authorizedRequest(path: "/coding/api/chats/\(chatId)/events", method: "GET", queryItems: items)
        let (data, _) = try await perform(req)
        return try Self.decodeJSON(CodingEventsResponse.self, from: data)
    }

    public func codingSearch(query: String, projectId: String? = nil, includeArchived: Bool = true) async throws -> [CodingSearchHit] {
        var items = [
            URLQueryItem(name: "query", value: query),
            URLQueryItem(name: "includeArchived", value: includeArchived ? "1" : "0"),
            URLQueryItem(name: "limit", value: "40")
        ]
        if let projectId { items.append(URLQueryItem(name: "projectId", value: projectId)) }
        let req = try authorizedRequest(path: "/coding/api/search", method: "GET", queryItems: items)
        let (data, _) = try await perform(req)
        return try Self.decodeJSON(CodingSearchResponse.self, from: data).hits
    }

    public func codingVerifyResumable(chatId: String) async throws -> CodingChat {
        var req = try authorizedRequest(path: "/coding/api/chats/\(chatId)/verify-resumable", method: "POST")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = Data("{}".utf8)
        let (data, _) = try await perform(req)
        return try Self.decodeJSON(CodingVerifyResumableResponse.self, from: data).chat
    }

    public func codingReply(
        chatId: String,
        text: String,
        requestId: String = "req_\(UUID().uuidString.lowercased())",
        senderDevice: String = "iphone"
    ) async throws -> CodingReplyResponse {
        var req = try authorizedRequest(path: "/coding/api/chats/\(chatId)/reply", method: "POST")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.timeoutInterval = 45
        let payload: [String: Any] = [
            "text": text,
            "requestId": requestId,
            "senderDevice": senderDevice
        ]
        req.httpBody = try JSONSerialization.data(withJSONObject: payload)
        let (data, _) = try await perform(req)
        return try Self.decodeJSON(CodingReplyResponse.self, from: data)
    }

    public func codingImportPreview(sources: [String], includeArchived: Bool) async throws -> CodingImportPreview {
        var req = try authorizedRequest(path: "/coding/api/import/preview", method: "POST")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let payload: [String: Any] = [
            "sources": sources,
            "selection": ["includeArchived": includeArchived]
        ]
        req.httpBody = try JSONSerialization.data(withJSONObject: payload)
        let (data, _) = try await perform(req)
        return try Self.decodeJSON(CodingImportPreviewResponse.self, from: data).preview
    }

    public func codingImportRun(sources: [String], includeArchived: Bool) async throws -> CodingImportJob {
        var req = try authorizedRequest(path: "/coding/api/import/run", method: "POST")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.timeoutInterval = 180
        let payload: [String: Any] = [
            "sources": sources,
            "selection": ["includeArchived": includeArchived]
        ]
        req.httpBody = try JSONSerialization.data(withJSONObject: payload)
        let (data, _) = try await perform(req)
        return try Self.decodeJSON(CodingImportRunResponse.self, from: data).job
    }

    public func codingPaseoTakeover(
        hostNodeId: String? = nil,
        includeSchedules: Bool = true,
        includeArchived: Bool = false,
        enableDirectRunner: Bool = true
    ) async throws -> PaseoTakeoverResponse {
        var req = try authorizedRequest(path: "/coding/api/paseo/takeover", method: "POST")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.timeoutInterval = 180
        var payload: [String: Any] = [
            "includeSchedules": includeSchedules,
            "includeArchived": includeArchived,
            "enableDirectRunner": enableDirectRunner
        ]
        if let hostNodeId, !hostNodeId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["hostNodeId"] = hostNodeId
        }
        req.httpBody = try JSONSerialization.data(withJSONObject: payload)
        let (data, _) = try await perform(req)
        return try Self.decodeJSON(PaseoTakeoverResponse.self, from: data)
    }

    public func codingChatTakeover(
        chatId: String,
        enableDirectRunner: Bool = true
    ) async throws -> CodingChat? {
        var req = try authorizedRequest(path: "/coding/api/chats/\(chatId)/takeover", method: "POST")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.timeoutInterval = 60
        let payload: [String: Any] = [
            "enableDirectRunner": enableDirectRunner
        ]
        req.httpBody = try JSONSerialization.data(withJSONObject: payload)
        let (data, _) = try await perform(req)
        return try Self.decodeJSON(CodingChatTakeoverResponse.self, from: data).chat
    }

    public func codingMigrationAudit() async throws -> PaseoMigrationAudit {
        let req = try authorizedRequest(path: "/coding/api/migration-audit", method: "GET")
        let (data, _) = try await perform(req)
        return try Self.decodeJSON(PaseoMigrationAudit.self, from: data)
    }
}

public struct CodingChatTakeoverResponse: Codable, Sendable {
    public let ok: Bool
    public let chat: CodingChat?
    public let nativeSessionId: String?
    public let resumeCommand: String?

    public init(
        ok: Bool = false,
        chat: CodingChat? = nil,
        nativeSessionId: String? = nil,
        resumeCommand: String? = nil
    ) {
        self.ok = ok
        self.chat = chat
        self.nativeSessionId = nativeSessionId
        self.resumeCommand = resumeCommand
    }

    private enum CodingKeys: String, CodingKey {
        case ok, chat, nativeSessionId, resumeCommand
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? false
        chat = try? c.decodeIfPresent(CodingChat.self, forKey: .chat)
        nativeSessionId = try? c.decodeIfPresent(String.self, forKey: .nativeSessionId)
        resumeCommand = try? c.decodeIfPresent(String.self, forKey: .resumeCommand)
    }
}
