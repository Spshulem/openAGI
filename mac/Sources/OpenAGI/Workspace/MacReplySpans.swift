import AppKit
import Foundation
import SupervisorChannelsKit
import SwiftUI

/// Stable quotable block extracted from a Markdown message on macOS (mirrors
/// iOS `MarkdownParser.replyBlocks`). `blockPath` is UI scroll/highlight only.
struct WorkspaceReplyBlock: Equatable, Sendable, Identifiable {
  let blockPath: String
  let itemNumber: Int?
  let text: String
  var id: String { blockPath }
}

enum WorkspaceMarkdownReplyBlocks {
  private static let orderedListRegex = try? NSRegularExpression(pattern: #"^(\d+)[.)]\s+(.+)$"#)
  private final class BlocksBox: NSObject {
    let blocks: [WorkspaceReplyBlock]
    init(_ blocks: [WorkspaceReplyBlock]) { self.blocks = blocks }
  }
  private static let cache: NSCache<NSString, BlocksBox> = {
    let c = NSCache<NSString, BlocksBox>()
    c.countLimit = 512
    return c
  }()

  static func parse(_ raw: String) -> [WorkspaceReplyBlock] {
    if let hit = cache.object(forKey: raw as NSString) {
      return hit.blocks
    }
    let result = parseUncached(raw)
    cache.setObject(BlocksBox(result), forKey: raw as NSString)
    return result
  }

  private static func parseUncached(_ raw: String) -> [WorkspaceReplyBlock] {
    let lines = raw.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
    var out: [WorkspaceReplyBlock] = []
    var listIndex = 0
    var itemIndex = 0
    var inList = false
    var paraIndex = 0
    var paraLines: [String] = []

    func flushPara() {
      let joined = paraLines.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
      paraLines.removeAll()
      guard !joined.isEmpty else { return }
      out.append(WorkspaceReplyBlock(blockPath: "para:\(paraIndex)", itemNumber: nil, text: joined))
      paraIndex += 1
    }

    func flushList() {
      if inList {
        inList = false
        itemIndex = 0
        listIndex += 1
      }
    }

    for rawLine in lines {
      let line = rawLine.trimmingCharacters(in: .whitespaces)
      if line.isEmpty {
        flushPara()
        continue
      }
      if let regex = orderedListRegex,
         let match = regex.firstMatch(in: line, range: NSRange(location: 0, length: line.utf16.count)),
         let ordRange = Range(match.range, in: line) {
        flushPara()
        let full = String(line[ordRange])
        if let dot = full.firstIndex(where: { $0 == "." || $0 == ")" }),
           let num = Int(full[..<dot]) {
          let body = full[full.index(after: dot)...].trimmingCharacters(in: .whitespaces)
          if !inList { inList = true; itemIndex = 0 }
          out.append(WorkspaceReplyBlock(
            blockPath: "list:\(listIndex)/item:\(itemIndex)",
            itemNumber: num,
            text: body
          ))
          itemIndex += 1
          continue
        }
      }
      if line.hasPrefix("- ") || line.hasPrefix("* ") || line.hasPrefix("• ") {
        flushPara()
        let body = String(line.dropFirst(2)).trimmingCharacters(in: .whitespaces)
        if !body.isEmpty {
          if !inList { inList = true; itemIndex = 0 }
          out.append(WorkspaceReplyBlock(
            blockPath: "list:\(listIndex)/item:\(itemIndex)",
            itemNumber: nil,
            text: body
          ))
          itemIndex += 1
          continue
        }
      }
      flushList()
      paraLines.append(line)
    }
    flushPara()
    flushList()
    return out
  }
}

/// Multi-quote chip bar rendered above the macOS Supervisor composer when the
/// owner replies to one or more individual lines/bullets.
struct MacReplySpansComposerBar: View {
  let spans: [ReplySpan]
  let onUpdateAnswer: (String, String) -> Void
  let onRemove: (String) -> Void

  @ObservedObject private var appearance = WorkspaceAppearanceStore.shared

  var body: some View {
    VStack(alignment: .leading, spacing: 5) {
      ForEach(spans) { span in
        HStack(spacing: 8) {
          Text(span.itemNumber.map { "\($0)" } ?? "↩")
            .font(.system(size: 10, weight: .bold).monospacedDigit())
            .foregroundStyle(appearance.accentForeground)
            .frame(minWidth: 18, minHeight: 18)
            .padding(.horizontal, 3)
            .background(appearance.accent, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
          Text(span.text)
            .font(.system(size: 11.5))
            .foregroundStyle(appearance.muted)
            .lineLimit(1)
            .frame(maxWidth: .infinity, alignment: .leading)
          TextField("Reply…", text: Binding(
            get: { span.answer ?? "" },
            set: { onUpdateAnswer(span.id, $0) }
          ))
          .textFieldStyle(.roundedBorder)
          .controlSize(.small)
          .frame(width: 140)
          Button {
            onRemove(span.id)
          } label: {
            Image(systemName: "xmark")
              .font(.system(size: 10, weight: .semibold))
              .foregroundStyle(appearance.muted)
          }
          .buttonStyle(.plain)
          .help("Remove quote (Esc)")
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(appearance.edge, lineWidth: 0.5))
      }
    }
  }
}

/// Renders individually quotable Markdown blocks on macOS with a trailing
/// hover reply arrow and right-click context menu (`Reply` / `Add to reply`,
/// `Copy`). Supports the `R` keyboard shortcut via `onHoverChange`.
struct MacQuotableMessageBlocksView: View, Equatable {
  let messageId: String
  let blocks: [WorkspaceReplyBlock]
  let hasDraftSpans: Bool
  let surfaceScheme: WorkspaceSurfaceScheme
  let accentTheme: WorkspaceAccentTheme
  let onReplyBlock: (WorkspaceReplyBlock) -> Void
  var onHoverChange: ((WorkspaceReplyBlock?) -> Void)? = nil

  init(
    messageId: String,
    blocks: [WorkspaceReplyBlock],
    hasDraftSpans: Bool,
    surfaceScheme: WorkspaceSurfaceScheme = .oled,
    accentTheme: WorkspaceAccentTheme = .emerald,
    onReplyBlock: @escaping (WorkspaceReplyBlock) -> Void,
    onHoverChange: ((WorkspaceReplyBlock?) -> Void)? = nil
  ) {
    self.messageId = messageId
    self.blocks = blocks
    self.hasDraftSpans = hasDraftSpans
    self.surfaceScheme = surfaceScheme
    self.accentTheme = accentTheme
    self.onReplyBlock = onReplyBlock
    self.onHoverChange = onHoverChange
  }

  static func == (lhs: MacQuotableMessageBlocksView, rhs: MacQuotableMessageBlocksView) -> Bool {
    lhs.messageId == rhs.messageId
      && lhs.blocks == rhs.blocks
      && lhs.hasDraftSpans == rhs.hasDraftSpans
      && lhs.surfaceScheme == rhs.surfaceScheme
      && lhs.accentTheme == rhs.accentTheme
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 5) {
      ForEach(blocks) { block in
        QuotableBlockRow(
          messageId: messageId,
          block: block,
          hasDraftSpans: hasDraftSpans,
          surfaceScheme: surfaceScheme,
          accentTheme: accentTheme,
          onReplyBlock: onReplyBlock,
          onHoverChange: onHoverChange
        )
        .equatable()
      }
    }
    .environment(\.openURL, WorkspaceMarkdownContent.sharedOpenURLAction)
  }
}

private struct QuotableBlockRow: View, Equatable {
  let messageId: String
  let block: WorkspaceReplyBlock
  let hasDraftSpans: Bool
  let surfaceScheme: WorkspaceSurfaceScheme
  let accentTheme: WorkspaceAccentTheme
  let onReplyBlock: (WorkspaceReplyBlock) -> Void
  let onHoverChange: ((WorkspaceReplyBlock?) -> Void)?

  @State private var isHovered = false

  private var hoverID: String { "quotable:\(messageId):\(block.blockPath)" }

  static func == (lhs: QuotableBlockRow, rhs: QuotableBlockRow) -> Bool {
    lhs.messageId == rhs.messageId
      && lhs.block == rhs.block
      && lhs.hasDraftSpans == rhs.hasDraftSpans
      && lhs.surfaceScheme == rhs.surfaceScheme
      && lhs.accentTheme == rhs.accentTheme
  }

  static func isPlainInlineBlock(_ text: String) -> Bool {
    if text.contains("\n") { return false }
    let trimmed = text.trimmingCharacters(in: .whitespaces)
    if trimmed.isEmpty { return true }
    if trimmed.hasPrefix("#") || trimmed.hasPrefix(">") || trimmed.hasPrefix("```") || trimmed.hasPrefix("|") || trimmed.hasPrefix("![") {
      return false
    }
    if trimmed.hasPrefix("+ ") || trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") {
      return false
    }
    let compact = trimmed.filter { !$0.isWhitespace }
    if compact.count >= 3, let marker = compact.first, marker == "-" || marker == "*" || marker == "_",
       compact.allSatisfy({ $0 == marker }) {
      return false
    }
    if trimmed.contains("![") && trimmed.contains("](") { return false }
    return true
  }

  var body: some View {
    Group {
      if let num = block.itemNumber {
        HStack(alignment: .top, spacing: 5) {
          Text("\(num).")
            .font(WorkspaceTheme.Typography.chatBody.monospacedDigit())
            .foregroundStyle(WorkspaceTheme.muted)
          blockTextView
        }
      } else {
        blockTextView
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(.vertical, 1)
    .padding(.leading, 3)
    .padding(.trailing, 28)
    .background(
      isHovered ? WorkspaceTheme.surface(for: surfaceScheme).opacity(0.6) : Color.clear,
      in: RoundedRectangle(cornerRadius: 5, style: .continuous)
    )
    .overlay(alignment: .topTrailing) {
      if isHovered {
        Button {
          onReplyBlock(block)
        } label: {
          Image(systemName: "arrowshape.turn.up.left")
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(WorkspaceTheme.accent(for: accentTheme))
            .frame(width: 22, height: 22)
            .background(
              WorkspaceTheme.surfaceActive(for: surfaceScheme),
              in: RoundedRectangle(cornerRadius: 5, style: .continuous)
            )
        }
        .buttonStyle(.plain)
        .padding(.trailing, 2)
        .help(hasDraftSpans ? "Add to reply (R)" : "Reply to this line (R)")
      }
    }
    .contentShape(Rectangle())
    .onHover { hovering in
      if hovering {
        if WorkspaceScrollActivity.isLiveScrolling {
          let rowHoverID = hoverID
          WorkspaceScrollActivity.shared.deferHover(id: rowHoverID) {
            if !isHovered {
              isHovered = true
              onHoverChange?(block)
            }
          }
          return
        }
        if !isHovered {
          isHovered = true
          onHoverChange?(block)
        }
      } else {
        WorkspaceScrollActivity.shared.cancelDeferredHover(id: hoverID)
        if isHovered {
          isHovered = false
          onHoverChange?(nil)
        }
      }
    }
    .contextMenu {
      Button(hasDraftSpans ? "Add to reply" : "Reply", systemImage: "arrowshape.turn.up.left") {
        onReplyBlock(block)
      }
      Button("Copy", systemImage: "doc.on.doc") {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(block.text, forType: .string)
      }
    }
  }

  @ViewBuilder
  private var blockTextView: some View {
    if Self.isPlainInlineBlock(block.text) {
      Text(WorkspaceMarkdownParser.inline(block.text))
        .font(WorkspaceTheme.Typography.chatBody)
        .foregroundStyle(WorkspaceTheme.ink)
        .lineSpacing(4.5)
        .textSelection(.enabled)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
    } else {
      WorkspaceMarkdownContent(blocks: WorkspaceMarkdownParser.parse(block.text)).equatable()
    }
  }
}
