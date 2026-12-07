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

    public func codingChatEvents(chatId: String, beforeSeq: Int? = nil, limit: Int = 100) async throws -> CodingEventsResponse {
        var items = [URLQueryItem(name: "limit", value: String(limit))]
        if let beforeSeq { items.append(URLQueryItem(name: "beforeSeq", value: String(beforeSeq))) }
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
}
