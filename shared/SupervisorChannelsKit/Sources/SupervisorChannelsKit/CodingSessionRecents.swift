/// Recently opened coding sessions, then recents carried over from the host.
/// Skip rows that cannot be resolved and keep each exact thread key once.
public enum CodingSessionRecents {
    public static let visibleLimit = 6

    public static func resolve<Row>(
        keys: [String], rows: [Row], key: (Row) -> String, limit: Int = visibleLimit
    ) -> [Row] {
        guard limit > 0 else { return [] }
        let byKey = Dictionary(rows.map { (key($0), $0) }, uniquingKeysWith: { first, _ in first })
        var seen: Set<String> = []
        var recent: [Row] = []
        for id in keys {
            guard let row = byKey[id], seen.insert(id).inserted else { continue }
            recent.append(row)
            if recent.count == limit { break }
        }
        return recent
    }
}
