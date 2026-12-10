import AVFoundation

struct VoicePlayback {
  private struct Item {
    let id: String
    let audioMs: Double
    let endFrame: Int64
  }
  private(set) var scheduledFrames: Int64 = 0
  private(set) var completedFrames: Int64 = 0
  private var itemStartFrame: Int64 = 0
  private var items: [Item] = []

  mutating func beginReply() { itemStartFrame = scheduledFrames }
  @discardableResult
  mutating func schedule(_ frames: Int64) -> Bool {
    // Realtime can deliver an entire spoken reply ahead of playback.
    guard scheduledFrames - completedFrames + frames <= 24_000 * 120 else { return false }
    scheduledFrames += frames
    return true
  }
  mutating func complete(_ frames: Int64) { completedFrames += frames }

  mutating func finishReply(itemId: String?, audioMs: Double?) {
    guard let itemId, !itemId.isEmpty, let audioMs, audioMs.isFinite, audioMs > 0,
          audioMs == Double(scheduledFrames - itemStartFrame) / 24 else { return }
    items.append(Item(id: itemId, audioMs: audioMs, endFrame: scheduledFrames))
  }

  mutating func acknowledgements() -> [VoiceControl] {
    var controls: [VoiceControl] = []
    while let item = items.first, item.endFrame <= completedFrames {
      items.removeFirst()
      controls.append(VoiceControl(type: "playback", itemId: item.id, playedMs: item.audioMs))
    }
    return controls
  }

  func playedMs(renderedFrames: Int64?) -> Int {
    let played = min(scheduledFrames, max(completedFrames, renderedFrames ?? completedFrames))
    return Int(max(0, played - itemStartFrame) / 24)
  }

  mutating func reset() { self = VoicePlayback() }
}

protocol VoiceAudioDevice: AnyObject {
  var onDrained: () -> Void { get set }
  var onFailure: () -> Void { get set }
  var drained: Bool { get }
  var echoCancellationEnabled: Bool { get }
  func startCapture(onPCM: @escaping () -> Void) throws
  func startCapture(echoCancelled: Bool, onPCM: @escaping () -> Void) throws
  func drainCapturedPCM(stopping: Bool) -> [Data]
  func beginReply()
  func play(_ pcm: Data) throws
  func finishReply(itemId: String?, audioMs: Double?)
  func playbackAcknowledgements() -> [VoiceControl]
  func interrupt() -> Int
  func stop()
}

extension VoiceAudioDevice {
  var echoCancellationEnabled: Bool { false }
  func startCapture(echoCancelled: Bool, onPCM: @escaping () -> Void) throws {
    try startCapture(onPCM: onPCM)
  }
}

final class VoiceAudio: VoiceAudioDevice {
  private let queue = DispatchQueue(label: "app.openagi.voice.audio")
  private var engine: AVAudioEngine?
  private let notificationCenter: NotificationCenter
  private var outputObserver: NSObjectProtocol?
  private var inputObserver: NSObjectProtocol?
  private var inputEngine: AVAudioEngine?
  private let player = AVAudioPlayerNode()
  private var converter: AVAudioConverter?
  private var playerAttached = false
  private var capturedPCM: [Data] = []
  private var playback = VoicePlayback()
  private var renderedFrameOffset: Int64 = 0
  private var playbackGeneration: UInt = 0
  private var echoCancellationActive = false
  var onDrained: () -> Void = {}
  var onFailure: () -> Void = {}

  var echoCancellationEnabled: Bool { queue.sync { echoCancellationActive } }

  private let wireFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 24_000, channels: 1, interleaved: true)!
  private let playFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24_000, channels: 1, interleaved: false)!

  init(notificationCenter: NotificationCenter = .default) {
    self.notificationCenter = notificationCenter
  }

  // The playback graph never touches inputNode. A separate input graph exists
  // only for a deliberate hold, so releasing it also releases the system mic.
  func prepareEngine(_ engine: AVAudioEngine) {
    queue.sync { attachOutput(engine) }
  }

  private func attachOutput(_ engine: AVAudioEngine) {
    self.engine = engine
    outputObserver = observe(engine: engine, input: false)
  }

  private func observe(engine: AVAudioEngine, input: Bool) -> NSObjectProtocol {
    notificationCenter.addObserver(
      forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
    ) { [weak self, weak engine] _ in
      guard let self, let engine else { return }
      self.queue.async {
        guard (input ? self.inputEngine : self.engine) === engine, !engine.isRunning else { return }
        self.failEngine()
      }
    }
  }

  func startCapture(onPCM: @escaping () -> Void) throws {
    try startCapture(echoCancelled: false, onPCM: onPCM)
  }

  func startCapture(echoCancelled: Bool, onPCM: @escaping () -> Void) throws {
    try queue.sync {
      if echoCancelled {
        if startDuplexVoiceProcessedCapture(onPCM: onPCM) {
          return
        }
        // Fall back to standard capture with echoCancellationActive = false;
        // VoiceSession suppresses mic upload during playback when AEC is unavailable.
      }
      echoCancellationActive = false
      let engine = AVAudioEngine()
      let input = engine.inputNode
      let format = input.outputFormat(forBus: 0)
      guard format.sampleRate > 0, format.channelCount > 0,
            let converter = AVAudioConverter(from: format, to: wireFormat) else {
        throw VoiceFailure("The microphone's audio format isn't available. Check the selected input device.")
      }
      self.converter = converter
      inputEngine = engine
      inputObserver = observe(engine: engine, input: true)
      installInputTap(on: input, engine: engine, format: format, onPCM: onPCM)
      do {
        engine.prepare()
        try engine.start()
        guard engine.isRunning else { throw VoiceFailure("The audio device stopped.") }
      } catch {
        stopInput()
        throw VoiceFailure("Couldn't start the microphone. Check the selected input device.")
      }
    }
  }

  /// Configures a single shared AVAudioEngine with Apple VoiceProcessingIO enabled
  /// on both inputNode and outputNode so CoreAudio subtracts playback echo from
  /// the microphone signal during hands-free duplex conversations.
  private func startDuplexVoiceProcessedCapture(onPCM: @escaping () -> Void) -> Bool {
    stopEngine()
    let engine = AVAudioEngine()
    do {
      try engine.inputNode.setVoiceProcessingEnabled(true)
      try engine.outputNode.setVoiceProcessingEnabled(true)
      attachOutput(engine)
      engine.attach(player)
      playerAttached = true
      engine.connect(player, to: engine.mainMixerNode, format: playFormat)
      let input = engine.inputNode
      let format = input.outputFormat(forBus: 0)
      guard format.sampleRate > 0, format.channelCount > 0,
            let converter = AVAudioConverter(from: format, to: wireFormat) else {
        stopEngine()
        return false
      }
      self.converter = converter
      self.inputEngine = engine
      installInputTap(on: input, engine: engine, format: format, onPCM: onPCM)
      engine.prepare()
      try engine.start()
      guard engine.isRunning else {
        stopEngine()
        return false
      }
      echoCancellationActive = true
      return true
    } catch {
      stopEngine()
      return false
    }
  }

  private func installInputTap(on input: AVAudioInputNode, engine: AVAudioEngine, format: AVAudioFormat, onPCM: @escaping () -> Void) {
    input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self, weak engine] buffer, _ in
      guard let self, let engine,
            let copy = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: buffer.frameLength) else { return }
      copy.frameLength = buffer.frameLength
      let source = UnsafeMutableAudioBufferListPointer(buffer.mutableAudioBufferList)
      let target = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
      for index in source.indices {
        if let from = source[index].mData, let to = target[index].mData {
          memcpy(to, from, Int(source[index].mDataByteSize))
        }
      }
      self.queue.async {
        guard self.inputEngine === engine else { return }
        self.convert(copy) { pcm in
          // Bound the handoff if the UI thread stalls.
          guard self.capturedPCM.count < 64 else { self.failEngine(); return }
          self.capturedPCM.append(pcm)
          onPCM()
        }
      }
    }
  }

  private func stopInput() {
    if let inputObserver { notificationCenter.removeObserver(inputObserver) }
    inputObserver = nil
    if let inEngine = inputEngine {
      inEngine.inputNode.removeTap(onBus: 0)
      if inEngine !== engine {
        inEngine.stop()
      }
    }
    inputEngine = nil
    converter = nil
    echoCancellationActive = false
  }

  private func startOutputIfNeeded() throws {
    guard engine == nil else { return }
    let engine = AVAudioEngine()
    attachOutput(engine)
    engine.attach(player)
    playerAttached = true
    engine.connect(player, to: engine.mainMixerNode, format: playFormat)
    engine.prepare()
    try engine.start()
  }

  private func convert(_ buffer: AVAudioPCMBuffer, onPCM: (Data) -> Void) {
    guard let converter else { return }
    let capacity = AVAudioFrameCount(ceil(Double(buffer.frameLength) * 24_000 / buffer.format.sampleRate)) + 64
    guard let converted = AVAudioPCMBuffer(pcmFormat: wireFormat, frameCapacity: capacity) else { return }
    var supplied = false
    var error: NSError?
    let status = converter.convert(to: converted, error: &error) { _, state in
      if supplied { state.pointee = .noDataNow; return nil }
      supplied = true
      state.pointee = .haveData
      return buffer
    }
    guard status != .error, error == nil else { onFailure(); return }
    guard converted.frameLength > 0, let samples = converted.int16ChannelData?[0] else { return }
    onPCM(Data(bytes: samples, count: Int(converted.frameLength) * 2))
  }

  func drainCapturedPCM(stopping: Bool = false) -> [Data] {
    queue.sync {
      if stopping { stopInput() }
      let pending = capturedPCM
      capturedPCM = []
      return pending
    }
  }

  func beginReply() {
    queue.sync { playback.beginReply() }
  }

  func play(_ pcm: Data) throws {
    guard !pcm.isEmpty, pcm.count % 2 == 0, pcm.count <= 64_000 else {
      throw VoiceFailure("The hub sent invalid voice audio. Start again.")
    }
    let frames = AVAudioFrameCount(pcm.count / 2)
    guard let buffer = AVAudioPCMBuffer(pcmFormat: playFormat, frameCapacity: frames),
          let samples = buffer.floatChannelData?[0] else { return }
    buffer.frameLength = frames
    pcm.withUnsafeBytes { bytes in
      for index in 0..<Int(frames) {
        let value = Int16(littleEndian: bytes.loadUnaligned(fromByteOffset: index * 2, as: Int16.self))
        samples[index] = Float(value) / 32768
      }
    }
    queue.async {
      do { try self.startOutputIfNeeded() } catch { self.failEngine(); return }
      guard let engine = self.engine, engine.isRunning else { self.failEngine(); return }
      let wasDrained = self.playback.scheduledFrames == self.playback.completedFrames
      guard self.playback.schedule(Int64(frames)) else {
        self.failEngine()
        return
      }
      // Idle time is not audio the owner heard.
      if wasDrained {
        self.player.stop()
        self.renderedFrameOffset = self.playback.completedFrames
        guard engine.isRunning else { self.failEngine(); return }
        self.player.play()
      }
      let mine = self.playbackGeneration
      self.player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { _ in
        self.queue.async {
          guard mine == self.playbackGeneration else { return }
          self.playback.complete(Int64(frames))
          self.onDrained()
        }
      }
    }
  }

  func finishReply(itemId: String?, audioMs: Double?) {
    queue.sync { playback.finishReply(itemId: itemId, audioMs: audioMs) }
  }

  func playbackAcknowledgements() -> [VoiceControl] {
    queue.sync { playback.acknowledgements() }
  }

  func interrupt() -> Int {
    queue.sync {
      guard let engine else { return 0 }
      guard engine.isRunning else { failEngine(); return 0 }
      let time = player.lastRenderTime.flatMap { player.playerTime(forNodeTime: $0) }
      let frames = time.map { renderedFrameOffset + Int64(Double($0.sampleTime) * 24_000 / $0.sampleRate) }
      let played = playback.playedMs(renderedFrames: frames)
      player.stop()
      playbackGeneration &+= 1
      playback.reset()
      renderedFrameOffset = 0
      guard engine.isRunning else { failEngine(); return max(0, played) }
      return max(0, played)
    }
  }

  var drained: Bool { queue.sync { playback.scheduledFrames == playback.completedFrames } }

  func stop() { queue.sync { stopEngine() } }

  private func failEngine() {
    stopEngine()
    onFailure()
  }

  private func stopEngine() {
    stopInput()
    if let outputObserver { notificationCenter.removeObserver(outputObserver) }
    outputObserver = nil
    capturedPCM = []
    playbackGeneration &+= 1
    player.stop()
    if let engine {
      engine.stop()
      if playerAttached { engine.detach(player) }
    }
    playerAttached = false
    engine = nil; converter = nil
    playback.reset()
    renderedFrameOffset = 0
  }
}
