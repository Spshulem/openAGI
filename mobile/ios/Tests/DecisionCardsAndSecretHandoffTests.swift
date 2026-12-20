import XCTest
@testable import OpenAGI

final class DecisionCardsAndSecretHandoffTests: XCTestCase {
    func testDecisionCardItemDecodesCamelAndSnakeCaseAndDropsMalformedItems() throws {
        let json = """
        {
          "id": "m_dc_1",
          "role": "assistant",
          "text": "Here is the hero comparison.",
          "at": "2026-12-20T18:00:00Z",
          "decision_cards": [
            {
              "id": "card_hero",
              "title": "Ship updated hero?",
              "summary": "Tighter headline and higher contrast CTA.",
              "kind": "before_after",
              "badges": [
                { "label": "CI Green", "tone": "good" },
                { "label": "Visual Diff", "tone": "warn" }
              ],
              "before": { "label": "Before", "points": ["Tall 2-line headline"] },
              "after": { "label": "After", "points": ["Single-line headline", "Higher contrast"] },
              "recommendation": "Ship it — clearer value prop above the fold.",
              "target_thread_key": "paseo:srv_1.abc",
              "env_name": "ELEVENLABS_API_KEY",
              "media": [
                { "id": "m1", "url": "/api/media/med_before", "label": "Before: Hero", "kind": "before", "pairGroupId": "hero_1" },
                { "id": "m2", "url": "/api/media/med_after", "label": "After: Hero", "kind": "after", "pairGroupId": "hero_1" },
                { "id": "bad_media", "url": "" }
              ],
              "options": [
                { "label": "Merge #366", "reply": "yes 42", "style": "primary" },
                { "label": "Hold", "reply": "no 42", "style": "secondary" }
              ]
            },
            {
              "id": "card_missing_title",
              "summary": "Should be dropped leniently."
            }
          ]
        }
        """

        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let decoded = try decoder.decode(ConversationMessage.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.decisionCards?.count, 1)
        let card = try XCTUnwrap(decoded.decisionCards?.first)
        XCTAssertEqual(card.id, "card_hero")
        XCTAssertEqual(card.kind, "before_after")
        XCTAssertEqual(card.targetThreadKey, "paseo:srv_1.abc")
        XCTAssertEqual(card.envName, "ELEVENLABS_API_KEY")
        XCTAssertEqual(card.badges.count, 2)
        XCTAssertEqual(card.media.count, 2)
        XCTAssertEqual(card.media[0].pairGroupId, "hero_1")
        XCTAssertEqual(card.before?.points, ["Tall 2-line headline"])
        XCTAssertEqual(card.after?.points.count, 2)
        XCTAssertEqual(card.options.count, 2)
        XCTAssertEqual(card.options[0].reply, "yes 42")
    }

    func testChatFinalFrameDecodesMediaAndDecisionCards() throws {
        let json = """
        {
          "reply": "Ready for your call.",
          "media": [
            { "id": "m_b", "url": "/api/media/b", "kind": "before" },
            { "id": "m_a", "url": "/api/media/a", "kind": "after" }
          ],
          "decision_cards": [
            {
              "id": "c_secret",
              "title": "Send ElevenLabs key",
              "kind": "secret_request",
              "target_thread_key": "paseo:srv_1.vid",
              "env_name": "ELEVENLABS_API_KEY"
            }
          ]
        }
        """
        let frame = try JSONDecoder().decode(ChatFinalFrame.self, from: Data(json.utf8))
        XCTAssertEqual(frame.media?.count, 2)
        XCTAssertEqual(frame.decisionCards?.count, 1)
        XCTAssertEqual(frame.decisionCards?.first?.kind, "secret_request")
        XCTAssertEqual(frame.decisionCards?.first?.envName, "ELEVENLABS_API_KEY")
    }

    func testChatHistoryCodecAndMergePreserveDecisionCards() throws {
        let card = DecisionCardItem(
            id: "dc_1",
            title: "Merge strictly #1?",
            summary: "All checks passing.",
            kind: "approval",
            before: .init(label: "Before", points: ["Open PR"]),
            after: .init(label: "After", points: ["Merged to main"]),
            badges: [.init(label: "Ready", tone: "good")],
            recommendation: "Merge now.",
            media: [InlineVisualItem(id: "v1", url: "/api/media/v1", kind: "before")],
            targetThreadKey: "paseo:srv_1.strictly",
            options: [.init(label: "Merge", reply: "yes 12", style: "primary")]
        )
        let serverMsg = ConversationMessage(
            id: "srv_dc_1",
            role: .assistant,
            text: "Summary",
            at: Date(timeIntervalSince1970: 1_766_250_000),
            decisionCards: [card]
        )

        let merged = ChatHistoryMerge.merge(local: [], server: [serverMsg])
        XCTAssertEqual(merged.count, 1)
        XCTAssertEqual(merged[0].decisionCards, [card])

        let saved = ChatHistoryCodec.saved(merged[0])
        let data = try JSONEncoder().encode(saved)
        let decodedEntry = try JSONDecoder().decode(SavedChatEntry.self, from: data)
        let restored = ChatHistoryCodec.message(decodedEntry)
        XCTAssertEqual(restored.decisionCards, [card])
    }

    func testDeliverSecretOutOfBandSendsExpectedPayloadAndRedactsSecretOnError() async throws {
        let secret = "sk-test-super-secret-value-999"
        StubProtocol.failure = nil
        StubProtocol.handler = { request in
            (
                HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!,
                Data(#"{"ok":true,"result":{"ok":true,"mode":"out_of_band_env_file","detail":"Saved ephemeral 0600 file."}}"#.utf8)
            )
        }

        let client = makeClient()
        let okRes = await client.deliverSecretOutOfBand(
            key: "paseo:srv_1.video",
            envName: "ELEVENLABS_API_KEY",
            value: secret,
            instruction: "Check voice list",
            queue: true,
            cleanupAfterUse: true
        )
        XCTAssertTrue(okRes.ok)
        XCTAssertEqual(okRes.mode, "out_of_band_env_file")
        XCTAssertEqual(StubProtocol.lastRequest?.httpMethod, "POST")
        XCTAssertEqual(StubProtocol.lastRequest?.url?.path, "/fleet/api/secrets/deliver")

        let body = try XCTUnwrap(readBody(StubProtocol.lastRequest))
        let json = try XCTUnwrap(try JSONSerialization.jsonObject(with: body) as? [String: Any])
        XCTAssertEqual(json["key"] as? String, "paseo:srv_1.video")
        XCTAssertEqual(json["envName"] as? String, "ELEVENLABS_API_KEY")
        XCTAssertEqual(json["value"] as? String, secret)
        XCTAssertEqual(json["allowPlaintextFallback"] as? Bool, false)
        XCTAssertEqual(json["confirmed"] as? Bool, true)
        XCTAssertEqual(json["cleanupAfterUse"] as? Bool, true)
        XCTAssertEqual(json["instruction"] as? String, "Check voice list")

        // Verify secret value is redacted from error text on transport failure.
        StubProtocol.failure = NSError(
            domain: "test",
            code: -1009,
            userInfo: [NSLocalizedDescriptionKey: "Request failed containing \(secret)"]
        )
        defer { StubProtocol.failure = nil }
        let errRes = await client.deliverSecretOutOfBand(
            key: "paseo:srv_1.video",
            envName: "ELEVENLABS_API_KEY",
            value: secret
        )
        XCTAssertFalse(errRes.ok)
        XCTAssertFalse(errRes.detail.contains(secret))
        XCTAssertTrue(errRes.detail.contains("[redacted]"))
    }

    private func makeClient() -> DaemonClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubProtocol.self]
        return DaemonClient(
            server: URL(string: "http://mac.tail1234.ts.net:43210")!,
            nodeID: "mobile:abc",
            token: String(repeating: "a", count: 43),
            session: URLSession(configuration: config)
        )
    }

    private func readBody(_ request: URLRequest?) -> Data? {
        guard let request else { return nil }
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }
        var data = Data()
        let bufferSize = 1024
        var buffer = [UInt8](repeating: 0, count: bufferSize)
        while stream.hasBytesAvailable {
            let read = stream.read(&buffer, maxLength: bufferSize)
            if read > 0 { data.append(buffer, count: read) } else { break }
        }
        return data
    }
}
