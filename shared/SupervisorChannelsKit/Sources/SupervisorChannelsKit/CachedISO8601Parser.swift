import Foundation

/// Zero-allocation ASCII ISO-8601 date parser and formatter avoiding ICU
/// `ISO8601DateFormatter` allocations and lock contention on hot SwiftUI/search paths.
public enum CachedISO8601Parser {
    private static let lock = NSLock()
    private static let maxFallbackCacheEntries = 512
    private static var fallbackCache: [String: Date] = [:]

    private static let fractionalFormatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
    private static let plainFormatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    /// Parses an ISO-8601 timestamp string using fast integer ASCII math.
    /// Falls back to a lock-guarded `ISO8601DateFormatter` with bounded cache
    /// only for rare non-standard formats.
    public static func parse(_ value: String, allowDateOnly: Bool = false) -> Date? {
        guard !value.isEmpty else { return nil }
        if let fast = parseFastASCII(value, allowDateOnly: allowDateOnly) {
            return fast
        }
        // Only fall back to Foundation for strings that don't have a clear invalid ASCII calendar date.
        if looksLikeStrictISODateWithBadDay(value) {
            return nil
        }
        lock.lock()
        defer { lock.unlock() }
        if let cached = fallbackCache[value] {
            return cached
        }
        let parsed = fractionalFormatter.date(from: value) ?? plainFormatter.date(from: value)
        if let parsed {
            if fallbackCache.count >= maxFallbackCacheEntries {
                fallbackCache.removeAll(keepingCapacity: true)
            }
            fallbackCache[value] = parsed
        }
        return parsed
    }

    private static func looksLikeStrictISODateWithBadDay(_ value: String) -> Bool {
        let bytes = Array(value.utf8)
        guard bytes.count >= 10,
              let year = bytes.withUnsafeBufferPointer({ parseDigits($0, 0, 4) }),
              bytes[4] == 45,
              let month = bytes.withUnsafeBufferPointer({ parseDigits($0, 5, 2) }),
              bytes[7] == 45,
              let day = bytes.withUnsafeBufferPointer({ parseDigits($0, 8, 2) }) else {
            return false
        }
        guard (1...12).contains(month) else { return true }
        return day < 1 || day > daysInMonth(year: year, month: month)
    }

    /// Formats a `Date` as UTC Internet ISO-8601 (`YYYY-MM-DDTHH:MM:SSZ`) without
    /// allocating an `ISO8601DateFormatter`.
    public static func format(_ date: Date, fractionalSeconds: Bool = false) -> String {
        let ti = date.timeIntervalSince1970
        var wholeSeconds = Int64(floor(ti))
        var millis = Int(((ti - Double(wholeSeconds)) * 1000.0).rounded())
        if millis >= 1000 {
            millis -= 1000
            wholeSeconds += 1
        } else if millis < 0 {
            millis += 1000
            wholeSeconds -= 1
        }
        let days = floorDiv(wholeSeconds, 86_400)
        let sod = Int(wholeSeconds - days * 86_400)
        let (year, month, day) = civilFromDays(days)
        let hour = sod / 3_600
        let minute = (sod % 3_600) / 60
        let second = sod % 60
        if fractionalSeconds {
            return String(
                format: "%04lld-%02d-%02dT%02d:%02d:%02d.%03dZ",
                year, month, day, hour, minute, second, millis
            )
        }
        return String(
            format: "%04lld-%02d-%02dT%02d:%02d:%02dZ",
            year, month, day, hour, minute, second
        )
    }

    // MARK: - Fast ASCII UTF-8 Parser

    private static func parseFastASCII(_ value: String, allowDateOnly: Bool) -> Date? {
        return value.utf8.withContiguousStorageIfAvailable { buf -> Date? in
            parseBytes(buf, allowDateOnly: allowDateOnly)
        } ?? {
            let bytes = Array(value.utf8)
            return bytes.withUnsafeBufferPointer { parseBytes($0, allowDateOnly: allowDateOnly) }
        }()
    }

    private static func parseBytes(_ b: UnsafeBufferPointer<UInt8>, allowDateOnly: Bool) -> Date? {
        var i = 0
        var end = b.count
        // Trim leading/trailing ASCII whitespace without allocating.
        while i < end && isWhitespace(b[i]) { i += 1 }
        while end > i && isWhitespace(b[end - 1]) { end -= 1 }
        let len = end - i
        guard len >= 10 else { return nil }

        guard let year = parseDigits(b, i, 4),
              b[i + 4] == 45 /* '-' */,
              let month = parseDigits(b, i + 5, 2),
              b[i + 7] == 45 /* '-' */,
              let day = parseDigits(b, i + 8, 2) else {
            return nil
        }
        guard (1...12).contains(month), day >= 1, day <= daysInMonth(year: year, month: month) else {
            return nil
        }
        i += 10
        if i == end {
            guard allowDateOnly else { return nil }
            let days = daysFromCivil(year: Int64(year), month: month, day: day)
            return Date(timeIntervalSince1970: Double(days * 86_400))
        }

        // Expect 'T', 't', or ' '.
        let sep = b[i]
        guard sep == 84 /* 'T' */ || sep == 116 /* 't' */ || sep == 32 /* ' ' */ else { return nil }
        i += 1
        guard end - i >= 8,
              let hour = parseDigits(b, i, 2),
              b[i + 2] == 58 /* ':' */,
              let minute = parseDigits(b, i + 3, 2),
              b[i + 5] == 58 /* ':' */,
              let second = parseDigits(b, i + 6, 2) else {
            return nil
        }
        guard (0...23).contains(hour), (0...59).contains(minute), (0...60).contains(second) else {
            return nil
        }
        i += 8

        var fracSeconds: Double = 0
        if i < end && (b[i] == 46 /* '.' */ || b[i] == 44 /* ',' */) {
            i += 1
            let fracStart = i
            var scale: Double = 0.1
            while i < end {
                let c = b[i]
                guard c >= 48 && c <= 57 else { break }
                if i - fracStart < 9 {
                    fracSeconds += Double(c - 48) * scale
                    scale *= 0.1
                }
                i += 1
            }
            guard i > fracStart else { return nil }
        }

        // Timezone offset: Z/z, +HH:MM, -HH:MM, +HHMM, -HHMM, +HH, -HH
        var offsetSeconds: Int64 = 0
        if i == end {
            return nil
        }
        let tz = b[i]
        if tz == 90 /* 'Z' */ || tz == 122 /* 'z' */ {
            i += 1
            guard i == end else { return nil }
        } else if tz == 43 /* '+' */ || tz == 45 /* '-' */ {
            let sign: Int64 = (tz == 43) ? 1 : -1
            i += 1
            let rem = end - i
            guard rem >= 2, let tzHour = parseDigits(b, i, 2), (0...23).contains(tzHour) else {
                return nil
            }
            i += 2
            var tzMin = 0
            if i < end {
                if b[i] == 58 /* ':' */ {
                    i += 1
                    guard end - i == 2, let m = parseDigits(b, i, 2), (0...59).contains(m) else { return nil }
                    tzMin = m
                    i += 2
                } else {
                    guard end - i == 2, let m = parseDigits(b, i, 2), (0...59).contains(m) else { return nil }
                    tzMin = m
                    i += 2
                }
            }
            guard i == end else { return nil }
            offsetSeconds = sign * Int64(tzHour * 3_600 + tzMin * 60)
        } else {
            return nil
        }

        let days = daysFromCivil(year: Int64(year), month: month, day: day)
        let wholeUTC = days * 86_400 + Int64(hour * 3_600 + minute * 60 + second) - offsetSeconds
        return Date(timeIntervalSince1970: Double(wholeUTC) + fracSeconds)
    }

    @inline(__always)
    private static func isWhitespace(_ byte: UInt8) -> Bool {
        byte == 32 || byte == 9 || byte == 10 || byte == 13
    }

    @inline(__always)
    private static func parseDigits(_ b: UnsafeBufferPointer<UInt8>, _ offset: Int, _ count: Int) -> Int? {
        var acc = 0
        for k in 0..<count {
            let c = b[offset + k]
            guard c >= 48 && c <= 57 else { return nil }
            acc = acc * 10 + Int(c - 48)
        }
        return acc
    }

    @inline(__always)
    private static func isLeapYear(_ year: Int) -> Bool {
        (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
    }

    @inline(__always)
    private static func daysInMonth(year: Int, month: Int) -> Int {
        switch month {
        case 1, 3, 5, 7, 8, 10, 12: return 31
        case 4, 6, 9, 11: return 30
        case 2: return isLeapYear(year) ? 29 : 28
        default: return 0
        }
    }

    @inline(__always)
    private static func floorDiv(_ a: Int64, _ b: Int64) -> Int64 {
        let q = a / b
        let r = a % b
        return (r < 0) ? (q - 1) : q
    }

    /// Howard Hinnant's civil-to-days algorithm (days since 1970-01-01).
    @inline(__always)
    private static func daysFromCivil(year yInput: Int64, month m: Int, day d: Int) -> Int64 {
        let y = yInput - (m <= 2 ? 1 : 0)
        let era = (y >= 0 ? y : y - 399) / 400
        let yoe = y - era * 400
        let doy = (153 * (Int64(m) + (m > 2 ? -3 : 9)) + 2) / 5 + Int64(d) - 1
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
        return era * 146_097 + doe - 719_468
    }

    /// Inverse of `daysFromCivil`: converts days since 1970-01-01 to (year, month, day).
    @inline(__always)
    private static func civilFromDays(_ zInput: Int64) -> (Int64, Int, Int) {
        let z = zInput + 719_468
        let era = (z >= 0 ? z : z - 146_096) / 146_097
        let doe = z - era * 146_097
        let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365
        let y = yoe + era * 400
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100)
        let mp = (5 * doy + 2) / 153
        let d = Int(doy - (153 * mp + 2) / 5 + 1)
        let m = Int(mp + (mp < 10 ? 3 : -9))
        return (y + (m <= 2 ? 1 : 0), m, d)
    }
}
