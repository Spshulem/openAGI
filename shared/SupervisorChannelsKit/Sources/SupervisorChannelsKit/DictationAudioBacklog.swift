// Only acknowledged audio is removed. Retrying a request just resets its
// cursor, so it replays exactly the same frames before new audio is submitted.
struct DictationAudioBacklog<Buffer> {
    struct Slice {
        let buffer: Buffer
        let frames: Int
    }

    private var slices: [Slice] = []
    private(set) var frames = 0
    let capacity: Int

    init(capacity: Int) { self.capacity = capacity }

    mutating func append(_ buffer: Buffer, frames count: Int) -> Bool {
        guard count > 0, count <= capacity - frames else { return false }
        slices.append(Slice(buffer: buffer, frames: count))
        frames += count
        return true
    }

    func unread(from cursor: Int, upTo limit: Int) -> ArraySlice<Slice> {
        guard cursor < slices.count, cursor < limit else { return [] }
        return slices[cursor..<min(slices.count, limit)]
    }

    mutating func acknowledge(_ count: Int) {
        frames -= slices.prefix(count).reduce(0) { $0 + $1.frames }
        slices.removeFirst(count)
    }
}
