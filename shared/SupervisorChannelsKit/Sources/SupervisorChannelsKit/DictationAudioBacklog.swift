// Only acknowledged audio is removed. Retrying a request just resets its
// cursor, so it replays exactly the same frames before new audio is submitted.
struct DictationAudioBacklog<Buffer> {
    struct Slice {
        let buffer: Buffer
        let frames: Int
        let quiet: Bool
    }

    private var slices: [Slice] = []
    private(set) var frames = 0
    let capacity: Int

    init(capacity: Int) { self.capacity = capacity }

    mutating func append(_ buffer: Buffer, frames count: Int, quiet: Bool = false) -> Bool {
        guard count > 0, count <= capacity - frames else { return false }
        slices.append(Slice(buffer: buffer, frames: count, quiet: quiet))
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


// Prefer a pause to cutting through a word. The hard limit still leaves
// ample headroom before Speech's per-request time limit in continuous speech.
struct DictationChunkBoundary {
    private(set) var frames = 0
    private var quietFrames = 0

    mutating func append(frames count: Int, quiet: Bool, sampleRate: Double) -> Bool {
        frames += count
        quietFrames = quiet ? quietFrames + count : 0
        return frames >= Int(sampleRate * 24)
            || (frames >= Int(sampleRate * 16) && quietFrames >= Int(sampleRate * 0.25))
    }
}
