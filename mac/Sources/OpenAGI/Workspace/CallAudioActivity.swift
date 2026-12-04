import CoreAudio
import Foundation

/// Detects whether *another* application on this Mac (such as Zoom, Google Meet,
/// Slack Huddle, FaceTime, or Teams) is currently actively capturing from the
/// microphone — without opening or recording any audio ourselves.
///
/// Music, podcasts, and videos only use audio output, so checking microphone
/// input activity avoids false-positives from media playback.
enum CallAudioActivity {
  /// Returns true when another process is actively running audio input.
  /// On macOS 14.2+ this inspects CoreAudio's per-process input flags directly
  /// (so it remains accurate even while our own local keyword listener is active).
  /// On earlier macOS 14.0–14.1 releases it falls back to checking the default
  /// input device when OpenAGI itself is not capturing.
  static func isAnotherAppUsingMicrophone(selfCapturing: Bool) -> Bool {
    if #available(macOS 14.2, *) {
      if let otherProcessUsingMic = checkOtherProcessesUsingInput() {
        return otherProcessUsingMic
      }
    }
    if selfCapturing { return false }
    return isDefaultInputDeviceRunning()
  }

  @available(macOS 14.2, *)
  private static func checkOtherProcessesUsingInput() -> Bool? {
    var address = AudioObjectPropertyAddress(
      mSelector: kAudioHardwarePropertyProcessObjectList,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    var dataSize: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(
      AudioObjectID(kAudioObjectSystemObject),
      &address,
      0,
      nil,
      &dataSize
    ) == noErr else { return nil }
    let count = Int(dataSize) / MemoryLayout<AudioObjectID>.size
    guard count > 0 else { return false }

    var processObjects = [AudioObjectID](repeating: 0, count: count)
    guard AudioObjectGetPropertyData(
      AudioObjectID(kAudioObjectSystemObject),
      &address,
      0,
      nil,
      &dataSize,
      &processObjects
    ) == noErr else { return nil }

    let myPid = pid_t(ProcessInfo.processInfo.processIdentifier)
    for objectID in processObjects {
      var inputAddr = AudioObjectPropertyAddress(
        mSelector: kAudioProcessPropertyIsRunningInput,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
      )
      var runningInput: UInt32 = 0
      var runningSize = UInt32(MemoryLayout<UInt32>.size)
      guard AudioObjectGetPropertyData(objectID, &inputAddr, 0, nil, &runningSize, &runningInput) == noErr,
            runningInput != 0 else {
        continue
      }

      var pidAddr = AudioObjectPropertyAddress(
        mSelector: kAudioProcessPropertyPID,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
      )
      var pid: pid_t = 0
      var pidSize = UInt32(MemoryLayout<pid_t>.size)
      if AudioObjectGetPropertyData(objectID, &pidAddr, 0, nil, &pidSize, &pid) == noErr {
        if pid != myPid { return true }
      }
    }
    return false
  }

  private static func isDefaultInputDeviceRunning() -> Bool {
    var deviceAddress = AudioObjectPropertyAddress(
      mSelector: kAudioHardwarePropertyDefaultInputDevice,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    var deviceID = AudioDeviceID(kAudioObjectUnknown)
    var deviceSize = UInt32(MemoryLayout<AudioDeviceID>.size)
    guard AudioObjectGetPropertyData(
      AudioObjectID(kAudioObjectSystemObject),
      &deviceAddress,
      0,
      nil,
      &deviceSize,
      &deviceID
    ) == noErr, deviceID != AudioDeviceID(kAudioObjectUnknown) else {
      return false
    }

    // kAudioDevicePropertyDeviceIsRunningSomewhere reports whole-device activity
    // (output OR input). Never treat a duplex device (e.g. USB interface or AirPods)
    // as confirmed microphone capture when per-process input inspection is unavailable.
    if deviceHasOutputChannels(deviceID) {
      return false
    }

    var runningAddress = AudioObjectPropertyAddress(
      mSelector: kAudioDevicePropertyDeviceIsRunningSomewhere,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    var running: UInt32 = 0
    var runningSize = UInt32(MemoryLayout<UInt32>.size)
    guard AudioObjectGetPropertyData(deviceID, &runningAddress, 0, nil, &runningSize, &running) == noErr else {
      return false
    }
    return running != 0
  }

  private static func deviceHasOutputChannels(_ deviceID: AudioDeviceID) -> Bool {
    var address = AudioObjectPropertyAddress(
      mSelector: kAudioDevicePropertyStreamConfiguration,
      mScope: kAudioObjectPropertyScopeOutput,
      mElement: kAudioObjectPropertyElementMain
    )
    var dataSize: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(deviceID, &address, 0, nil, &dataSize) == noErr,
          dataSize >= UInt32(MemoryLayout<AudioBufferList>.size) else {
      return false
    }
    let raw = UnsafeMutableRawPointer.allocate(
      byteCount: Int(dataSize),
      alignment: MemoryLayout<AudioBufferList>.alignment
    )
    defer { raw.deallocate() }
    guard AudioObjectGetPropertyData(deviceID, &address, 0, nil, &dataSize, raw) == noErr else {
      return true
    }
    let list = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
    return list.contains { $0.mNumberChannels > 0 }
  }
}
