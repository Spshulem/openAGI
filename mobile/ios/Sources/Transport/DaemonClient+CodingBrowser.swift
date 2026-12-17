import Foundation
import SupervisorChannelsKit

extension DaemonClient {
    public func codingBrowserSessions(chatId: String? = nil, projectId: String? = nil) async throws -> [CodingBrowserSession] {
        var items: [URLQueryItem] = []
        // Browser sessions are shared at project scope. Prefer the project
        // query when a chat is selected so sibling chats can see the same
        // authenticated session and live takeover.
        if let projectId, !projectId.isEmpty {
            items.append(URLQueryItem(name: "projectId", value: projectId))
        } else if let chatId, !chatId.isEmpty {
            items.append(URLQueryItem(name: "chatId", value: chatId))
        }
        let req = try authorizedRequest(path: "/coding/api/browser/sessions", method: "GET", queryItems: items)
        let (data, _) = try await perform(req)
        return try Self.decodeJSON(CodingBrowserSessionsResponse.self, from: data).sessions
    }

    public func codingBrowserOpenSession(
        chatId: String? = nil,
        projectId: String? = nil,
        profileId: String? = nil,
        initialUrl: String? = nil
    ) async throws -> CodingBrowserSession {
        var req = try authorizedRequest(path: "/coding/api/browser/sessions", method: "POST")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = [:]
        if let chatId, !chatId.isEmpty { body["chatId"] = chatId }
        if let projectId, !projectId.isEmpty { body["projectId"] = projectId }
        if let profileId, !profileId.isEmpty { body["profileId"] = profileId }
        if let initialUrl, !initialUrl.isEmpty { body["initialUrl"] = initialUrl }
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, _) = try await perform(req)
        return try Self.decodeJSON(CodingBrowserSessionResponse.self, from: data).session
    }

    public func codingBrowserTakeover(sessionId: String) async throws -> CodingBrowserSession {
        var req = try authorizedRequest(path: "/coding/api/browser/sessions/\(sessionId)/takeover", method: "POST")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: ["device": "iphone"])
        let (data, _) = try await perform(req)
        return try Self.decodeJSON(CodingBrowserSessionResponse.self, from: data).session
    }

    public func codingBrowserPrivateLogin(sessionId: String) async throws -> CodingBrowserSession {
        var req = try authorizedRequest(path: "/coding/api/browser/sessions/\(sessionId)/private-login", method: "POST")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: ["device": "iphone"])
        let (data, _) = try await perform(req)
        return try Self.decodeJSON(CodingBrowserSessionResponse.self, from: data).session
    }

    public func codingBrowserHandback(sessionId: String) async throws -> CodingBrowserHandbackResponse {
        var req = try authorizedRequest(path: "/coding/api/browser/sessions/\(sessionId)/handback", method: "POST")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: ["device": "iphone"])
        let (data, _) = try await perform(req)
        return try Self.decodeJSON(CodingBrowserHandbackResponse.self, from: data)
    }

    public func codingBrowserInput(sessionId: String, payload: [String: String]) async throws {
        var req = try authorizedRequest(path: "/coding/api/browser/sessions/\(sessionId)/input", method: "POST")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = payload
        body["device"] = "iphone"
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        _ = try await perform(req)
    }

    public func codingBrowserInputPoint(sessionId: String, op: String, x: Int, y: Int, deltaY: Int = 0) async throws {
        var req = try authorizedRequest(path: "/coding/api/browser/sessions/\(sessionId)/input", method: "POST")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = ["op": op, "x": x, "y": y, "device": "iphone"]
        if op == "scroll" { body["deltaY"] = deltaY }
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        _ = try await perform(req)
    }

    public func codingBrowserClose(sessionId: String) async throws {
        var req = try authorizedRequest(path: "/coding/api/browser/sessions/\(sessionId)/close", method: "POST")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: ["reason": "iphone_owner_close"])
        _ = try await perform(req)
    }

    public func codingBrowserProfiles(projectId: String? = nil) async throws -> [CodingBrowserProfile] {
        var items: [URLQueryItem] = []
        if let projectId, !projectId.isEmpty { items.append(URLQueryItem(name: "projectId", value: projectId)) }
        let req = try authorizedRequest(path: "/coding/api/browser/profiles", method: "GET", queryItems: items)
        let (data, _) = try await perform(req)
        return try Self.decodeJSON(CodingBrowserProfilesResponse.self, from: data).profiles
    }

    public func codingBrowserRevokeProfile(profileId: String) async throws -> CodingBrowserProfileActionResponse {
        var req = try authorizedRequest(path: "/coding/api/browser/profiles/\(profileId)/revoke", method: "POST")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: ["reason": "iphone_owner_revoke"])
        let (data, _) = try await perform(req)
        return try Self.decodeJSON(CodingBrowserProfileActionResponse.self, from: data)
    }

    public func codingBrowserLogoutProfile(profileId: String) async throws -> CodingBrowserProfileActionResponse {
        var req = try authorizedRequest(path: "/coding/api/browser/profiles/\(profileId)/logout", method: "POST")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: ["reason": "iphone_owner_logout"])
        let (data, _) = try await perform(req)
        return try Self.decodeJSON(CodingBrowserProfileActionResponse.self, from: data)
    }

    public func codingBrowserStreamRequest(sessionId: String) throws -> URLRequest {
        var req = try authorizedRequest(path: "/coding/api/browser/sessions/\(sessionId)/stream", method: "GET")
        if let url = req.url, var comps = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            comps.scheme = (comps.scheme == "https") ? "wss" : "ws"
            req.url = comps.url
        }
        return req
    }
}
