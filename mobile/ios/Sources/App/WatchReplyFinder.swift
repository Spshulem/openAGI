import Foundation

/// Finds the Supervisor's answer to a message sent from the Watch. The hub
/// tags every reply with the turn id it answers, so this matches by that id,
/// never by text.
@MainActor
enum WatchReplyFinder {
    /// The text for the Watch: plain words (no markdown marks to read aloud),
    /// at most `limit` characters.
    static func reply(toActionID actionID: String, in messages: [ConversationMessage], limit: Int = 1200) -> String? {
        let turn = SupervisorActionCenter.turnID(actionID)
        let answer = messages.last { message in
            guard message.role != .user, let id = message.requestId else { return false }
            return id == turn || id.hasPrefix(turn + "-r")
        }
        guard let answer else { return nil }
        if answer.status == "failed" { return "The Supervisor couldn't answer that. Check the Supervisor chat on your iPhone." }
        let plain = plainText(answer.text)
        guard !plain.isEmpty else { return nil }
        return plain.count > limit ? String(plain.prefix(limit - 1)) + "…" : plain
    }

    nonisolated static func plainText(_ markdown: String) -> String {
        var text = markdown
        for mark in ["**", "__", "`"] { text = text.replacingOccurrences(of: mark, with: "") }
        let lines = text.split(separator: "\n", omittingEmptySubsequences: true).map { line -> String in
            var l = line.trimmingCharacters(in: .whitespaces)
            while l.hasPrefix("#") { l.removeFirst() }
            if l.hasPrefix("- ") || l.hasPrefix("* ") { l.removeFirst(2) }
            return l.trimmingCharacters(in: .whitespaces)
        }
        return lines.filter { !$0.isEmpty }.joined(separator: "\n")
    }
}
