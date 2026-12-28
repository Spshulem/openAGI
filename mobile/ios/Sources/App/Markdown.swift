import SwiftUI
import UIKit

// DESIGN.md's Chat section: "Assistant replies render Markdown -- bold,
// inline code, fenced code blocks, bullet and numbered lists, links. A reply
// full of raw `**asterisks**` is the clearest possible sign the app does not
// understand its own content." No third-party dependencies are allowed (see
// mobile/ios's build constraints), and SwiftUI's own
// `AttributedString(markdown:)` only ever handles *inline* spans -- it has
// no concept of block structure (paragraphs, lists, code fences), and a
// `Text` built from a "full" parse still renders every block as one run of
// characters with no bullets, numbers, or fences. This file supplies the
// missing block layer by hand: split the raw text into ordered blocks first,
// then hand each block's inline text to `AttributedString(markdown:)` for
// bold/code/link spans only.
public struct MarkdownListItem: Equatable, Sendable {
    public let depth: Int
    public let text: String

    public init(depth: Int, text: String) {
        self.depth = depth
        self.text = text
    }
}

public struct MarkdownNumberedItem: Equatable, Sendable {
    public let number: Int
    public let text: String

    public init(number: Int, text: String) {
        self.number = number
        self.text = text
    }
}

/// Stable addressable block extracted from a Markdown message so long-press /
/// hover reply actions can quote one exact bullet, numbered item, paragraph,
/// heading, blockquote, or code block (`PR 4`).
public struct MarkdownReplyBlock: Equatable, Sendable, Identifiable {
    public let blockPath: String
    public let itemNumber: Int?
    public let text: String
    public let block: MarkdownBlock

    public var id: String { blockPath }

    public var accessibilityActionTitle: String {
        if let n = itemNumber { return "Reply to item \(n)" }
        switch block {
        case .bulletList, .nestedBulletList: return "Reply to bullet"
        case .heading: return "Reply to heading"
        case .blockquote: return "Reply to quote"
        case .codeBlock: return "Reply to code block"
        default: return "Reply to paragraph"
        }
    }

    public init(blockPath: String, itemNumber: Int? = nil, text: String, block: MarkdownBlock) {
        self.blockPath = blockPath
        self.itemNumber = itemNumber
        self.text = text
        self.block = block
    }
}

public enum MarkdownBlock: Equatable, Sendable {
    case paragraph(String)
    // "## Plan" -- models reach for headings to structure longer replies;
    // shown as bold section text rather than a literal run of #'s.
    case heading(level: Int, text: String)
    case bulletList([String])
    case nestedBulletList([MarkdownListItem])
    case numberedList([String])
    case orderedList([MarkdownNumberedItem])
    case blockquote(String)
    case thematicBreak
    case table(headers: [String], rows: [[String]])
    case codeBlock(language: String?, code: String)
    case image(InlineVisualItem)
    case mediaGallery([InlineVisualItem])
}

public enum MarkdownParser {
    private final class CachedBlocks: NSObject {
        let blocks: [MarkdownBlock]
        init(_ blocks: [MarkdownBlock]) { self.blocks = blocks }
    }

    nonisolated(unsafe) private static let parseCache: NSCache<NSString, CachedBlocks> = {
        let cache = NSCache<NSString, CachedBlocks>()
        cache.countLimit = 512
        return cache
    }()

    private static let inlineImageRegex = try? NSRegularExpression(
        pattern: #"!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)"#
    )

    // Line-based block splitter covering paragraphs, headings, lists (including
    // nested indented bullets), blockquotes, thematic breaks, GFM pipe tables,
    // and fenced code blocks.
    public static func parse(_ text: String) -> [MarkdownBlock] {
        let cacheKey = text as NSString
        if let cached = parseCache.object(forKey: cacheKey) {
            return cached.blocks
        }
        var blocks: [MarkdownBlock] = []
        let lines = SupervisorLink.verificationMarkdown(text).components(separatedBy: "\n")
        var paragraphLines: [String] = []
        var bulletItems: [MarkdownListItem] = []
        var orderedItems: [MarkdownNumberedItem] = []
        var listIsOrdered = false
        var pendingImages: [InlineVisualItem] = []
        var pendingListImages: [InlineVisualItem] = []

        func flushImages() {
            guard !pendingImages.isEmpty else { return }
            let paired = InlineVisualItem.pairConsecutive(pendingImages)
            if paired.count == 1 {
                blocks.append(.image(paired[0]))
            } else {
                blocks.append(.mediaGallery(paired))
            }
            pendingImages.removeAll()
        }

        func flushParagraph() {
            guard !paragraphLines.isEmpty else { return }
            let joined = paragraphLines.joined(separator: " ").trimmingCharacters(in: .whitespaces)
            if !joined.isEmpty { blocks.append(.paragraph(joined)) }
            paragraphLines.removeAll()
        }
        func flushList() {
            if listIsOrdered {
                if !orderedItems.isEmpty {
                    let isSequentialOneBased = orderedItems.enumerated().allSatisfy { idx, item in item.number == idx + 1 }
                    if isSequentialOneBased {
                        blocks.append(.numberedList(orderedItems.map(\.text)))
                    } else {
                        blocks.append(.orderedList(orderedItems))
                    }
                    orderedItems.removeAll()
                }
            } else {
                if !bulletItems.isEmpty {
                    if bulletItems.contains(where: { $0.depth > 0 }) {
                        blocks.append(.nestedBulletList(bulletItems))
                    } else {
                        blocks.append(.bulletList(bulletItems.map(\.text)))
                    }
                    bulletItems.removeAll()
                }
            }
            if !pendingListImages.isEmpty {
                pendingImages.append(contentsOf: pendingListImages)
                pendingListImages.removeAll()
                flushImages()
            }
        }

        var index = 0
        while index < lines.count {
            let rawLine = lines[index]
            let line = rawLine.trimmingCharacters(in: .whitespaces)

            if line.hasPrefix("```") {
                flushParagraph()
                flushList()
                flushImages()
                let language = String(line.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                var codeLines: [String] = []
                index += 1
                while index < lines.count, !lines[index].trimmingCharacters(in: .whitespaces).hasPrefix("```") {
                    codeLines.append(lines[index])
                    index += 1
                }
                if index < lines.count { index += 1 } // consume the closing fence, if the text had one
                blocks.append(.codeBlock(language: language.isEmpty ? nil : language, code: codeLines.joined(separator: "\n")))
                continue
            }

            if let parsedTable = parseTable(from: lines, startIndex: index) {
                flushParagraph()
                flushList()
                flushImages()
                blocks.append(.table(headers: parsedTable.headers, rows: parsedTable.rows))
                index = parsedTable.nextIndex
                continue
            }

            if let heading = headingText(line) {
                flushParagraph()
                flushList()
                flushImages()
                blocks.append(.heading(level: heading.level, text: heading.text))
                index += 1
                continue
            }

            if isThematicBreak(line) {
                flushParagraph()
                flushList()
                flushImages()
                blocks.append(.thematicBreak)
                index += 1
                continue
            }

            if line.hasPrefix(">") {
                flushParagraph()
                flushList()
                flushImages()
                var quoteLines: [String] = []
                while index < lines.count {
                    let trimmedQuote = lines[index].trimmingCharacters(in: .whitespaces)
                    guard trimmedQuote.hasPrefix(">") else { break }
                    var body = trimmedQuote.dropFirst()
                    if body.first == " " { body = body.dropFirst() }
                    quoteLines.append(String(body))
                    index += 1
                }
                let joinedQuote = quoteLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                if !joinedQuote.isEmpty {
                    blocks.append(.blockquote(joinedQuote))
                }
                continue
            }

            if let standaloneImages = parseStandaloneImageLine(line) {
                flushParagraph()
                flushList()
                pendingImages.append(contentsOf: standaloneImages)
                index += 1
                continue
            }

            if let item = bulletItem(rawLine) {
                flushParagraph()
                flushImages()
                if listIsOrdered { flushList() }
                listIsOrdered = false
                let extracted = extractInlineImages(from: item.text)
                if !extracted.images.isEmpty {
                    if !extracted.cleanedText.isEmpty {
                        bulletItems.append(MarkdownListItem(depth: item.depth, text: extracted.cleanedText))
                    }
                    pendingListImages.append(contentsOf: extracted.images)
                } else {
                    bulletItems.append(item)
                }
                index += 1
                continue
            }

            if let item = numberedItem(line) {
                flushParagraph()
                flushImages()
                if !listIsOrdered { flushList() }
                listIsOrdered = true
                let extracted = extractInlineImages(from: item.text)
                if !extracted.images.isEmpty {
                    if !extracted.cleanedText.isEmpty {
                        orderedItems.append(MarkdownNumberedItem(number: item.number, text: extracted.cleanedText))
                    }
                    pendingListImages.append(contentsOf: extracted.images)
                } else {
                    orderedItems.append(MarkdownNumberedItem(number: item.number, text: item.text))
                }
                index += 1
                continue
            }

            if line.isEmpty {
                flushParagraph()
                let keepOrderedList = listIsOrdered && !orderedItems.isEmpty && nextNonEmptyLineIsNumberedItem(lines, after: index)
                if !keepOrderedList {
                    flushList()
                }
                if !pendingImages.isEmpty && !nextNonEmptyLineIsImage(lines, after: index) {
                    flushImages()
                }
                index += 1
                continue
            }

            flushList()
            flushImages()
            let extracted = extractInlineImages(from: line)
            if !extracted.images.isEmpty {
                if !extracted.cleanedText.isEmpty {
                    paragraphLines.append(extracted.cleanedText)
                }
                flushParagraph()
                pendingImages.append(contentsOf: extracted.images)
            } else {
                paragraphLines.append(line)
            }
            index += 1
        }
        flushParagraph()
        flushList()
        flushImages()
        parseCache.setObject(CachedBlocks(blocks), forKey: cacheKey)
        return blocks
    }

    /// Extracts stable, individually quotable blocks (`list:N/item:M`, `para:N`,
    /// `heading:N`, `quote:N`, `code:N`) preserving source ordered-list numbers.
    public static func replyBlocks(from text: String) -> [MarkdownReplyBlock] {
        var out: [MarkdownReplyBlock] = []
        var listIndex = 0
        var paraIndex = 0
        var headingIndex = 0
        var quoteIndex = 0
        var codeIndex = 0
        var tableIndex = 0
        var imageIndex = 0
        var breakIndex = 0
        for block in parse(text) {
            switch block {
            case let .paragraph(body):
                let clean = body.trimmingCharacters(in: .whitespacesAndNewlines)
                if !clean.isEmpty {
                    out.append(MarkdownReplyBlock(blockPath: "para:\(paraIndex)", text: clean, block: block))
                    paraIndex += 1
                }
            case let .heading(_, body):
                let clean = body.trimmingCharacters(in: .whitespacesAndNewlines)
                if !clean.isEmpty {
                    out.append(MarkdownReplyBlock(blockPath: "heading:\(headingIndex)", text: clean, block: block))
                    headingIndex += 1
                }
            case let .bulletList(items):
                for (idx, item) in items.enumerated() {
                    let clean = item.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !clean.isEmpty else { continue }
                    out.append(MarkdownReplyBlock(blockPath: "list:\(listIndex)/item:\(idx)", text: clean, block: .bulletList([item])))
                }
                listIndex += 1
            case let .nestedBulletList(items):
                for (idx, item) in items.enumerated() {
                    let clean = item.text.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !clean.isEmpty else { continue }
                    out.append(MarkdownReplyBlock(blockPath: "list:\(listIndex)/item:\(idx)", text: clean, block: .nestedBulletList([item])))
                }
                listIndex += 1
            case let .numberedList(items):
                for (idx, item) in items.enumerated() {
                    let clean = item.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !clean.isEmpty else { continue }
                    out.append(MarkdownReplyBlock(
                        blockPath: "list:\(listIndex)/item:\(idx)",
                        itemNumber: idx + 1,
                        text: clean,
                        block: .orderedList([MarkdownNumberedItem(number: idx + 1, text: item)])
                    ))
                }
                listIndex += 1
            case let .orderedList(items):
                for (idx, item) in items.enumerated() {
                    let clean = item.text.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !clean.isEmpty else { continue }
                    out.append(MarkdownReplyBlock(
                        blockPath: "list:\(listIndex)/item:\(idx)",
                        itemNumber: item.number,
                        text: clean,
                        block: .orderedList([item])
                    ))
                }
                listIndex += 1
            case let .blockquote(body):
                let clean = body.trimmingCharacters(in: .whitespacesAndNewlines)
                if !clean.isEmpty {
                    out.append(MarkdownReplyBlock(blockPath: "quote:\(quoteIndex)", text: clean, block: block))
                    quoteIndex += 1
                }
            case let .codeBlock(_, code):
                let clean = code.trimmingCharacters(in: .whitespacesAndNewlines)
                if !clean.isEmpty {
                    out.append(MarkdownReplyBlock(blockPath: "code:\(codeIndex)", text: clean, block: block))
                    codeIndex += 1
                }
            case let .table(headers, rows):
                let summary = ([headers] + rows).map { $0.joined(separator: " | ") }.joined(separator: "\n")
                out.append(MarkdownReplyBlock(blockPath: "table:\(tableIndex)", text: summary, block: block))
                tableIndex += 1
            case let .image(item):
                let label = item.label ?? item.url
                out.append(MarkdownReplyBlock(blockPath: "image:\(imageIndex)", text: label, block: block))
                imageIndex += 1
            case let .mediaGallery(items):
                let label = items.compactMap(\.label).joined(separator: ", ")
                out.append(MarkdownReplyBlock(blockPath: "gallery:\(imageIndex)", text: label.isEmpty ? "Images" : label, block: block))
                imageIndex += 1
            case .thematicBreak:
                out.append(MarkdownReplyBlock(blockPath: "break:\(breakIndex)", text: "---", block: block))
                breakIndex += 1
            }
        }
        return out
    }

    private static func isValidImageURL(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        if trimmed.hasPrefix("/api/media/") { return true }
        guard let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              scheme == "https" || scheme == "http",
              url.host != nil else {
            return false
        }
        return true
    }

    private static func parseStandaloneImageLine(_ line: String) -> [InlineVisualItem]? {
        guard line.contains("!["), line.contains("](") else { return nil }
        let extracted = extractInlineImages(from: line)
        guard !extracted.images.isEmpty, extracted.cleanedText.isEmpty else { return nil }
        return extracted.images
    }

    private static func nextNonEmptyLineIsImage(_ lines: [String], after index: Int) -> Bool {
        var lookahead = index + 1
        while lookahead < lines.count {
            let trimmed = lines[lookahead].trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty {
                lookahead += 1
                continue
            }
            return parseStandaloneImageLine(trimmed) != nil
        }
        return false
    }

    private static func extractInlineImages(from text: String) -> (cleanedText: String, images: [InlineVisualItem]) {
        guard text.contains("!["), text.contains("]("),
              let regex = inlineImageRegex else {
            return (text, [])
        }
        let ns = text as NSString
        let matches = regex.matches(in: text, options: [], range: NSRange(location: 0, length: ns.length))
        guard !matches.isEmpty else { return (text, []) }

        var images: [InlineVisualItem] = []
        var rangesToRemove: [NSRange] = []
        for match in matches {
            let altRange = match.range(at: 1)
            let urlRange = match.range(at: 2)
            guard urlRange.location != NSNotFound else { continue }
            let rawURL = ns.substring(with: urlRange).trimmingCharacters(in: .whitespacesAndNewlines)
            guard isValidImageURL(rawURL) else { continue }
            let rawAlt = altRange.location != NSNotFound
                ? ns.substring(with: altRange).trimmingCharacters(in: .whitespacesAndNewlines)
                : ""
            let label: String? = rawAlt.isEmpty ? nil : rawAlt
            images.append(InlineVisualItem(url: rawURL, label: label))
            rangesToRemove.append(match.range(at: 0))
        }
        guard !images.isEmpty else { return (text, []) }

        let mutable = NSMutableString(string: text)
        for range in rangesToRemove.reversed() {
            mutable.replaceCharacters(in: range, with: " ")
        }
        let cleaned = (mutable as String)
            .replacingOccurrences(of: #"[ \t]{2,}"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return (cleaned, images)
    }

    public static func extractImageURLs(from text: String) -> Set<String> {
        guard text.contains("!["), text.contains("](") else { return [] }
        var urls: Set<String> = []
        for block in parse(text) {
            switch block {
            case let .image(item):
                urls.insert(item.normalizedURLKey)
            case let .mediaGallery(items):
                for item in items {
                    urls.insert(item.normalizedURLKey)
                }
            default:
                break
            }
        }
        return urls
    }

    private static func isThematicBreak(_ line: String) -> Bool {
        guard !line.isEmpty else { return false }
        let compact = line.filter { !$0.isWhitespace }
        guard compact.count >= 3, let marker = compact.first, marker == "-" || marker == "*" || marker == "_" else {
            return false
        }
        return compact.allSatisfy { $0 == marker }
    }

    private static func parseTable(from lines: [String], startIndex: Int) -> (headers: [String], rows: [[String]], nextIndex: Int)? {
        guard startIndex + 1 < lines.count else { return nil }
        let headerRaw = lines[startIndex].trimmingCharacters(in: .whitespaces)
        let sepRaw = lines[startIndex + 1].trimmingCharacters(in: .whitespaces)
        guard headerRaw.contains("|"), sepRaw.contains("|") else { return nil }
        let headers = parseTableCells(headerRaw)
        let separators = parseTableCells(sepRaw)
        guard !headers.isEmpty, headers.count == separators.count, separators.allSatisfy(isSeparatorCell) else {
            return nil
        }
        var rows: [[String]] = []
        var idx = startIndex + 2
        while idx < lines.count {
            let rowLine = lines[idx].trimmingCharacters(in: .whitespaces)
            guard !rowLine.isEmpty,
                  rowLine.contains("|"),
                  !rowLine.hasPrefix("```"),
                  !isThematicBreak(rowLine),
                  headingText(rowLine) == nil else {
                break
            }
            var cells = parseTableCells(rowLine)
            if cells.count < headers.count {
                cells.append(contentsOf: Array(repeating: "", count: headers.count - cells.count))
            } else if cells.count > headers.count {
                cells = Array(cells.prefix(headers.count))
            }
            rows.append(cells)
            idx += 1
        }
        return (headers, rows, idx)
    }

    private static func isSeparatorCell(_ cell: String) -> Bool {
        let trimmed = cell.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty else { return false }
        var slice = trimmed[...]
        if slice.first == ":" { slice = slice.dropFirst() }
        if slice.last == ":" { slice = slice.dropLast() }
        return !slice.isEmpty && slice.allSatisfy { $0 == "-" }
    }

    private static func parseTableCells(_ raw: String) -> [String] {
        var content = raw.trimmingCharacters(in: .whitespaces)
        if content.hasPrefix("|") { content.removeFirst() }
        if content.hasSuffix("|"), !content.hasSuffix("\\|") { content.removeLast() }
        var cells: [String] = []
        var current = ""
        var escaped = false
        for ch in content {
            if escaped {
                if ch != "|" { current.append("\\") }
                current.append(ch)
                escaped = false
            } else if ch == "\\" {
                escaped = true
            } else if ch == "|" {
                cells.append(current.trimmingCharacters(in: .whitespaces))
                current.removeAll(keepingCapacity: true)
            } else {
                current.append(ch)
            }
        }
        if escaped { current.append("\\") }
        cells.append(current.trimmingCharacters(in: .whitespaces))
        return cells
    }

    private static func headingText(_ line: String) -> (level: Int, text: String)? {
        let hashes = line.prefix(while: { $0 == "#" }).count
        guard (1...6).contains(hashes) else { return nil }
        let rest = line.dropFirst(hashes)
        guard rest.first == " " else { return nil }
        let text = rest.trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "#"))
            .trimmingCharacters(in: .whitespaces)
        return text.isEmpty ? nil : (hashes, text)
    }

    private static func bulletItem(_ rawLine: String) -> MarkdownListItem? {
        var leadingSpaces = 0
        var idx = rawLine.startIndex
        while idx < rawLine.endIndex {
            let ch = rawLine[idx]
            if ch == " " {
                leadingSpaces += 1
            } else if ch == "\t" {
                leadingSpaces += 2
            } else {
                break
            }
            idx = rawLine.index(after: idx)
        }
        let trimmed = rawLine[idx...]
        for marker in ["- ", "* ", "+ "] where trimmed.hasPrefix(marker) {
            let text = String(trimmed.dropFirst(marker.count)).trimmingCharacters(in: .whitespaces)
            let depth = min(3, leadingSpaces / 2)
            return MarkdownListItem(depth: depth, text: text)
        }
        return nil
    }

    private static func nextNonEmptyLineIsNumberedItem(_ lines: [String], after index: Int) -> Bool {
        var lookahead = index + 1
        while lookahead < lines.count {
            let trimmed = lines[lookahead].trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty {
                lookahead += 1
                continue
            }
            return numberedItem(trimmed) != nil
        }
        return false
    }

    private static func numberedItem(_ line: String) -> (number: Int, text: String)? {
        guard let dot = line.firstIndex(of: ".") else { return nil }
        let prefix = line[line.startIndex..<dot]
        guard !prefix.isEmpty, prefix.allSatisfy(\.isNumber), let number = Int(prefix) else { return nil }
        let afterDot = line.index(after: dot)
        guard afterDot < line.endIndex, line[afterDot] == " " else { return nil }
        return (number: number, text: String(line[line.index(after: afterDot)...]))
    }

    // Inline-only: bold, italic, inline code spans, and links. Never touches
    // block structure -- that has already been decided above.
    public static func inline(_ raw: String, codeFontSize: CGFloat? = nil) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        guard var parsed = try? AttributedString(markdown: raw, options: options) else {
            return AttributedString(raw)
        }
        let codeBackground = Color(uiColor: UIColor.label.withAlphaComponent(0.13))
        let codeFont: Font
        if let codeFontSize {
            codeFont = Font.system(size: codeFontSize, design: .monospaced)
        } else {
            codeFont = Font.system(.footnote, design: .monospaced)
        }
        let codeRanges: [Range<AttributedString.Index>] = parsed.runs.compactMap { run in
            guard run.inlinePresentationIntent?.contains(.code) == true else { return nil }
            return run.range
        }
        for range in codeRanges {
            parsed[range][AttributeScopes.SwiftUIAttributes.FontAttribute.self] = codeFont
            parsed[range][AttributeScopes.SwiftUIAttributes.BackgroundColorAttribute.self] = codeBackground
        }
        return parsed
    }
}

// Shared message cleanup and collapse rules for full-width user cards and
// borderless assistant turns across ChatView and FleetConversationView.
enum ChatMessageDisplay {
    static let collapseNewlineThreshold = 7
    static let collapseCharThreshold = 480
    static let collapsedLineLimit = 6
    static let collapsedPreviewCharLimit = 420

    // Cleanly unwrap raw `<paseo-system ...>...</paseo-system>` and
    // `<agent-response ...>...</agent-response>` XML wrappers when present,
    // preserving the inner readable text.
    static func unwrapSystemWrappers(_ raw: String) -> String {
        guard raw.contains("<") else { return raw }
        var text = raw

        for _ in 0..<2 {
            let before = text
            text = text.replacingOccurrences(
                of: #"(?is)<paseo-system\b[^>]*>([\s\S]*?)</paseo-system>"#,
                with: "$1",
                options: .regularExpression
            )
            text = text.replacingOccurrences(
                of: #"(?is)<agent-response\b[^>]*>([\s\S]*?)</agent-response>"#,
                with: "$1",
                options: .regularExpression
            )
            if text == before { break }
        }

        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.range(of: #"^(?is)<(?:paseo-system|agent-response)\b[^>]*>"#, options: .regularExpression) != nil {
            text = trimmed
                .replacingOccurrences(
                    of: #"^(?is)<(?:paseo-system|agent-response)\b[^>]*>"#,
                    with: "",
                    options: .regularExpression
                )
                .replacingOccurrences(
                    of: #"(?is)</(?:paseo-system|agent-response)>\s*$"#,
                    with: "",
                    options: .regularExpression
                )
        }

        if text != raw {
            text = text
                .replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return text
    }

    static func shouldCollapseUserMessage(_ text: String) -> Bool {
        if text.count > collapseCharThreshold { return true }
        var newlineCount = 0
        for ch in text where ch == "\n" {
            newlineCount += 1
            if newlineCount > collapseNewlineThreshold { return true }
        }
        return false
    }

    static func collapsedPreview(_ text: String) -> String {
        let lines = text.components(separatedBy: "\n")
        var preview: String
        var truncated = false
        if lines.count > collapsedLineLimit {
            preview = lines.prefix(collapsedLineLimit).joined(separator: "\n")
            truncated = true
        } else {
            preview = text
        }
        if preview.count > collapsedPreviewCharLimit {
            let endIdx = preview.index(preview.startIndex, offsetBy: collapsedPreviewCharLimit)
            var slice = String(preview[..<endIdx])
            if let lastSpace = slice.lastIndex(where: { $0 == " " || $0 == "\n" }),
               slice.distance(from: slice.startIndex, to: lastSpace) > collapsedPreviewCharLimit / 2 {
                slice = String(slice[..<lastSpace])
            }
            preview = slice
            truncated = true
        }
        let cleaned = preview.trimmingCharacters(in: .whitespacesAndNewlines)
        return truncated ? (cleaned + "…") : cleaned
    }
}

// DESIGN.md: "Fenced code uses the mono face on a subtly darker fill,
// scrolls horizontally rather than wrapping, and is long-press copyable."
// Reuses `Theme.edge` (the hairline colour) as that "subtly darker fill"
// rather than inventing a seventh palette value -- DESIGN.md's Colour
// section is explicit that the palette is "six values per mode. Nothing
// else."
struct CodeBlockView: View {
    @Environment(\.chatFontSize) private var size
    let code: String

    var body: some View {
        let monoSize = (size * 0.82).rounded()
        ScrollView(.horizontal, showsIndicators: false) {
            Text(code)
                .font(.system(size: monoSize, design: .monospaced))
                .foregroundStyle(Theme.ink)
                .padding(Theme.Spacing.x3)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surfaceFill)
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
        )
        .contextMenu {
            Button {
                UIPasteboard.general.string = code
            } label: {
                Label("Copy", systemImage: "doc.on.doc")
            }
        }
    }
}

// Renders a full assistant reply: an ordered stack of blocks, each drawn per
// DESIGN.md's Chat section.
struct MarkdownContent: View {
    @Environment(\.chatFont) private var chatFont
    @Environment(\.chatFontSize) private var size
    let blocks: [MarkdownBlock]

    private var inlineCodeSize: CGFloat {
        (size * 0.88).rounded()
    }

    var body: some View {
        // Paseo-grade reading rhythm: generous line height and 12pt between blocks.
        VStack(alignment: .leading, spacing: 12) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { offset, block in
                blockView(block, isFirst: offset == 0)
            }
        }
        .lineSpacing(MarkdownMetrics.lineSpacing(size))
        .lineLimit(nil)
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder
    private func blockView(_ block: MarkdownBlock, isFirst: Bool) -> some View {
        switch block {
        case .paragraph(let raw):
            Text(MarkdownParser.inline(raw, codeFontSize: inlineCodeSize))
                .font(chatFont)
                .foregroundStyle(Theme.ink)
        case .heading(let level, let raw):
            let headingSize = MarkdownMetrics.headingSize(level: level, body: size)
            let headingCodeSize = (headingSize * 0.88).rounded()
            Text(MarkdownParser.inline(raw, codeFontSize: headingCodeSize))
                .font(.system(size: headingSize, weight: .semibold))
                .foregroundStyle(Theme.ink)
                .padding(.top, isFirst ? 0 : 6)
        case .bulletList(let items):
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    listRow(marker: "\u{2022}", raw: item, depth: 0)
                }
            }
        case .nestedBulletList(let items):
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    let marker = item.depth >= 1 ? "\u{25E6}" : "\u{2022}"
                    listRow(marker: marker, raw: item.text, depth: item.depth)
                }
            }
        case .numberedList(let items):
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(items.enumerated()), id: \.offset) { index, item in
                    listRow(marker: "\(index + 1).", raw: item, depth: 0)
                }
            }
        case .orderedList(let items):
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    listRow(marker: "\(item.number).", raw: item.text, depth: 0)
                }
            }
        case .blockquote(let raw):
            HStack(alignment: .top, spacing: Theme.Spacing.x2) {
                RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                    .fill(Theme.live.opacity(0.65))
                    .frame(width: 3)
                Text(MarkdownParser.inline(raw, codeFontSize: inlineCodeSize))
                    .font(chatFont)
                    .foregroundStyle(Theme.ink.opacity(0.9))
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.vertical, 2)
        case .thematicBreak:
            Rectangle()
                .fill(Theme.edge)
                .frame(height: 1)
                .padding(.vertical, 4)
        case .table(let headers, let rows):
            let tableFontSize = MarkdownMetrics.tableSize(size)
            let tableCodeSize = (tableFontSize * 0.88).rounded()
            MarkdownTableView(
                headers: headers,
                rows: rows,
                font: .system(size: tableFontSize),
                codeFontSize: tableCodeSize
            )
        case .codeBlock(_, let code):
            CodeBlockView(code: code)
        case .image(let item):
            InlineVisualGalleryView(items: [item])
        case .mediaGallery(let items):
            InlineVisualGalleryView(items: items)
        }
    }

    private func listRow(marker: String, raw: String, depth: Int) -> some View {
        let leadingIndent = CGFloat(max(0, depth)) * 16
        return HStack(alignment: .top, spacing: Theme.Spacing.x2) {
            Text(marker)
                .font(chatFont)
                .foregroundStyle(Theme.muted)
            Text(MarkdownParser.inline(raw, codeFontSize: inlineCodeSize))
                .font(chatFont)
                .foregroundStyle(Theme.ink)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.leading, leadingIndent)
        .fixedSize(horizontal: false, vertical: true)
    }
}

// Sizes relative to the chat text size, so a smaller or larger chat size
// keeps the same proportions.
enum MarkdownMetrics {
    static func headingSize(level: Int, body: CGFloat) -> CGFloat {
        switch level {
        case 1: return (body * 1.25).rounded()
        case 2: return (body * 1.15).rounded()
        case 3: return (body * 1.05).rounded()
        default: return body
        }
    }
    static func lineSpacing(_ body: CGFloat) -> CGFloat { (body * 0.28).rounded() }
    static func tableSize(_ body: CGFloat) -> CGFloat { (body * 0.93).rounded() }
}

// How wide a table cell may grow before its text wraps: share the visible
// width between the columns, so a table fits the screen when it reasonably
// can, but never narrower than a readable column (then the table scrolls
// sideways) and never wider than 300pt (long text wraps).
enum MarkdownTableLayout {
    // Caps on a cell's text; each cell adds `cellPadding` around it.
    static let minColumn: CGFloat = 90
    static let maxColumn: CGFloat = 300
    static let cellPadding: CGFloat = 20
    static func cellMaxWidth(available: CGFloat, columns: Int) -> CGFloat {
        guard available > 0, columns > 0 else { return maxColumn }
        // The table's border (2) and every cell's padding come out first, so
        // columns that all reach the cap still fit.
        let perColumn = (available - 2) / CGFloat(columns) - cellPadding
        return min(maxColumn, max(minColumn, perColumn))
    }
}

// Proposes at most `maxWidth` to its content and reports the content's own
// size: a short cell stays narrow, a long one wraps at the cap.
private struct CappedWidth: Layout {
    let maxWidth: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let child = subviews.first else { return .zero }
        let width = min(proposal.width ?? .infinity, maxWidth)
        return child.sizeThatFits(ProposedViewSize(width: width, height: nil))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(width: bounds.width, height: bounds.height))
    }
}

private struct MarkdownTableView: View {
    let headers: [String]
    let rows: [[String]]
    let font: Font
    let codeFontSize: CGFloat
    @State private var available: CGFloat = 0

    private var cellMax: CGFloat { MarkdownTableLayout.cellMaxWidth(available: available, columns: headers.count) }

    private func cell(_ raw: String, header: Bool) -> some View {
        CappedWidth(maxWidth: cellMax) {
            Text(MarkdownParser.inline(raw, codeFontSize: codeFontSize))
                .font(header ? font.weight(.semibold) : font)
                .foregroundStyle(Theme.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, MarkdownTableLayout.cellPadding / 2)
        .padding(.vertical, header ? 7 : 6)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    var body: some View {
        ScrollView(.horizontal, showsIndicators: true) {
            Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                GridRow {
                    ForEach(Array(headers.enumerated()), id: \.offset) { colIndex, header in
                        cell(header, header: true)
                            .overlay(alignment: .trailing) {
                                if colIndex + 1 < headers.count {
                                    Rectangle().fill(Theme.edge).frame(width: 1)
                                }
                            }
                    }
                }
                .background(Theme.edge.opacity(0.45))

                ForEach(Array(rows.enumerated()), id: \.offset) { rowIndex, row in
                    GridRow {
                        ForEach(0..<headers.count, id: \.self) { colIndex in
                            cell(colIndex < row.count ? row[colIndex] : "", header: false)
                                .overlay(alignment: .trailing) {
                                    if colIndex + 1 < headers.count {
                                        Rectangle().fill(Theme.edge).frame(width: 1)
                                    }
                                }
                        }
                    }
                    .background(rowIndex.isMultiple(of: 2) ? Color.clear : Theme.edge.opacity(0.18))
                    .overlay(alignment: .top) {
                        Rectangle().fill(Theme.edge).frame(height: 1)
                    }
                }
            }
            .background(Theme.surface)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(Theme.edge, lineWidth: 1)
            )
            // The table itself (not the scroller), so its width can be checked.
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("chat-markdown-table")
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { available = $0 }
    }
}
