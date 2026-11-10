// Системный звук macOS через ScreenCaptureKit: модуль N-API на Swift.
// Заголовки Node не нужны: функции N-API объявлены здесь и связываются при загрузке в процесс Electron.
// Отдаёт PCM Int16 16 кГц моно. На диск ничего не пишет.
import CoreAudio
import CoreMedia
import Foundation
import ScreenCaptureKit

typealias NapiEnv = OpaquePointer
typealias NapiValue = OpaquePointer
typealias NapiThreadsafeFunction = OpaquePointer
typealias NapiCallback = @convention(c) (NapiEnv?, OpaquePointer?) -> NapiValue?
typealias NapiCallJs = @convention(c) (NapiEnv?, NapiValue?, UnsafeMutableRawPointer?, UnsafeMutableRawPointer?) -> Void

@_silgen_name("napi_create_function")
func napi_create_function(_ env: NapiEnv?, _ name: UnsafePointer<CChar>?, _ length: Int, _ cb: NapiCallback, _ data: UnsafeMutableRawPointer?, _ result: UnsafeMutablePointer<NapiValue?>) -> Int32
@_silgen_name("napi_set_named_property")
func napi_set_named_property(_ env: NapiEnv?, _ object: NapiValue?, _ name: UnsafePointer<CChar>, _ value: NapiValue?) -> Int32
@_silgen_name("napi_get_cb_info")
func napi_get_cb_info(_ env: NapiEnv?, _ info: OpaquePointer?, _ argc: UnsafeMutablePointer<Int>?, _ argv: UnsafeMutablePointer<NapiValue?>?, _ thisArg: UnsafeMutablePointer<NapiValue?>?, _ data: UnsafeMutablePointer<UnsafeMutableRawPointer?>?) -> Int32
@_silgen_name("napi_create_string_utf8")
func napi_create_string_utf8(_ env: NapiEnv?, _ str: UnsafePointer<CChar>?, _ length: Int, _ result: UnsafeMutablePointer<NapiValue?>) -> Int32
@_silgen_name("napi_create_threadsafe_function")
func napi_create_threadsafe_function(_ env: NapiEnv?, _ fn: NapiValue?, _ resource: NapiValue?, _ resourceName: NapiValue?, _ maxQueue: Int, _ threads: Int, _ finalizeData: UnsafeMutableRawPointer?, _ finalize: OpaquePointer?, _ context: UnsafeMutableRawPointer?, _ callJs: NapiCallJs, _ result: UnsafeMutablePointer<NapiThreadsafeFunction?>) -> Int32
@_silgen_name("napi_call_threadsafe_function")
func napi_call_threadsafe_function(_ fn: NapiThreadsafeFunction?, _ data: UnsafeMutableRawPointer?, _ mode: Int32) -> Int32
@_silgen_name("napi_release_threadsafe_function")
func napi_release_threadsafe_function(_ fn: NapiThreadsafeFunction?, _ mode: Int32) -> Int32
@_silgen_name("napi_create_buffer_copy")
func napi_create_buffer_copy(_ env: NapiEnv?, _ length: Int, _ data: UnsafeRawPointer?, _ resultData: UnsafeMutablePointer<UnsafeMutableRawPointer?>?, _ result: UnsafeMutablePointer<NapiValue?>) -> Int32
@_silgen_name("napi_call_function")
func napi_call_function(_ env: NapiEnv?, _ recv: NapiValue?, _ fn: NapiValue?, _ argc: Int, _ argv: UnsafePointer<NapiValue?>?, _ result: UnsafeMutablePointer<NapiValue?>?) -> Int32
@_silgen_name("napi_get_undefined")
func napi_get_undefined(_ env: NapiEnv?, _ result: UnsafeMutablePointer<NapiValue?>) -> Int32
@_silgen_name("napi_throw_error")
func napi_throw_error(_ env: NapiEnv?, _ code: UnsafePointer<CChar>?, _ message: UnsafePointer<CChar>) -> Int32

private let nonBlocking: Int32 = 0
private let releaseMode: Int32 = 0
private let sampleRate = 16000
/// Очередь событий не растёт без предела: зависший JS теряет звук, а не память.
private let maxQueuedEvents = 256

/// Событие из потока захвата в поток JS. name — 'started', 'pcm', 'stopped' или код ошибки.
private final class NativeEvent {
  let name: String
  let pcm: Data?
  init(_ name: String, pcm: Data? = nil) {
    self.name = name
    self.pcm = pcm
  }
}

private let callJs: NapiCallJs = { env, callback, _, data in
  guard let data else { return }
  let event = Unmanaged<NativeEvent>.fromOpaque(data).takeRetainedValue()
  guard let env, let callback else { return }
  var undefined: NapiValue?
  _ = napi_get_undefined(env, &undefined)
  var name: NapiValue?
  _ = napi_create_string_utf8(env, event.name, event.name.utf8.count, &name)
  var payload: NapiValue? = undefined
  if let pcm = event.pcm {
    pcm.withUnsafeBytes { raw in
      _ = napi_create_buffer_copy(env, raw.count, raw.baseAddress, nil, &payload)
    }
  }
  let args: [NapiValue?] = [name, payload]
  args.withUnsafeBufferPointer { pointer in
    _ = napi_call_function(env, undefined, callback, 2, pointer.baseAddress, nil)
  }
}

private final class Capture: NSObject, SCStreamOutput, SCStreamDelegate {
  private let lock = NSLock()
  private var tsfn: NapiThreadsafeFunction?
  private var stream: SCStream?
  private let queue = DispatchQueue(label: "app.lessonprompter.system-audio")

  init(tsfn: NapiThreadsafeFunction) {
    self.tsfn = tsfn
  }

  func emit(_ name: String, pcm: Data? = nil) {
    lock.lock()
    defer { lock.unlock() }
    guard let tsfn else { return }
    let event = Unmanaged.passRetained(NativeEvent(name, pcm: pcm))
    if napi_call_threadsafe_function(tsfn, event.toOpaque(), nonBlocking) != 0 {
      event.release()
    }
  }

  func start() {
    Task {
      do {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard let display = content.displays.first else {
          self.emit("system-failed")
          return
        }
        let filter = SCContentFilter(display: display, excludingWindows: [])
        let config = SCStreamConfiguration()
        config.capturesAudio = true
        config.sampleRate = sampleRate
        config.channelCount = 1
        config.excludesCurrentProcessAudio = true
        // Видео система требует всегда: минимальный кадр раз в секунду, кадры сразу выбрасываются.
        config.width = 2
        config.height = 2
        config.minimumFrameInterval = CMTime(value: 1, timescale: 1)
        config.queueDepth = 3
        let stream = SCStream(filter: filter, configuration: config, delegate: self)
        try stream.addStreamOutput(self, type: .audio, sampleHandlerQueue: self.queue)
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: self.queue)
        try await stream.startCapture()
        if !self.keep(stream) {
          try? await stream.stopCapture()
          return
        }
        self.emit("started")
      } catch {
        self.emit(Capture.code(for: error))
      }
    }
  }

  /// false — stop() уже вызван, пока поток запускался: такой поток надо остановить.
  private func keep(_ stream: SCStream) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    if tsfn == nil { return false }
    self.stream = stream
    return true
  }

  func stop() {
    lock.lock()
    let stream = self.stream
    self.stream = nil
    let tsfn = self.tsfn
    self.tsfn = nil
    lock.unlock()
    if let tsfn { _ = napi_release_threadsafe_function(tsfn, releaseMode) }
    if let stream { Task { try? await stream.stopCapture() } }
  }

  private static func code(for error: Error) -> String {
    let nsError = error as NSError
    if nsError.domain == SCStreamErrorDomain, nsError.code == SCStreamError.userDeclined.rawValue {
      return "screen-denied"
    }
    return "system-failed"
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    emit(Capture.code(for: error))
  }

  func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .audio, sampleBuffer.isValid, let pcm = Capture.toInt16Mono(sampleBuffer) else { return }
    emit("pcm", pcm: pcm)
  }

  /// Float32 в Int16. Каналов один, но система вправе отдать несколько: тогда смешиваем.
  private static func toInt16Mono(_ sampleBuffer: CMSampleBuffer) -> Data? {
    guard let format = CMSampleBufferGetFormatDescription(sampleBuffer),
      let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(format)?.pointee,
      asbd.mFormatID == kAudioFormatLinearPCM, asbd.mBitsPerChannel == 32,
      asbd.mFormatFlags & kAudioFormatFlagIsFloat != 0
    else { return nil }
    let frames = CMSampleBufferGetNumSamples(sampleBuffer)
    if frames == 0 { return nil }
    let channels = Int(asbd.mChannelsPerFrame)
    let nonInterleaved = asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved != 0
    let bufferCount = nonInterleaved ? channels : 1
    let listSize = MemoryLayout<AudioBufferList>.size + max(0, bufferCount - 1) * MemoryLayout<AudioBuffer>.size
    let listMemory = UnsafeMutableRawPointer.allocate(byteCount: listSize, alignment: MemoryLayout<AudioBufferList>.alignment)
    defer { listMemory.deallocate() }
    let list = listMemory.bindMemory(to: AudioBufferList.self, capacity: 1)
    var blockBuffer: CMBlockBuffer?
    let status = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
      sampleBuffer, bufferListSizeNeededOut: nil, bufferListOut: list, bufferListSize: listSize,
      blockBufferAllocator: nil, blockBufferMemoryAllocator: nil,
      flags: kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment, blockBufferOut: &blockBuffer)
    guard status == noErr else { return nil }
    let buffers = UnsafeMutableAudioBufferListPointer(list)
    var out = [Int16](repeating: 0, count: frames)
    for i in 0..<frames {
      var sum: Float = 0
      if nonInterleaved {
        for buffer in buffers {
          sum += buffer.mData!.assumingMemoryBound(to: Float.self)[i]
        }
      } else {
        let data = buffers[0].mData!.assumingMemoryBound(to: Float.self)
        for c in 0..<channels { sum += data[i * channels + c] }
      }
      let mixed = max(-1, min(1, sum / Float(max(1, channels))))
      out[i] = Int16(mixed * 32767)
    }
    return out.withUnsafeBytes { Data($0) }
  }
}

private var current: Capture?

/// start(onEvent): onEvent(name, buffer?). Повторный start заменяет прежний захват.
private let startFn: NapiCallback = { env, info in
  var argc = 1
  var argv: [NapiValue?] = [nil]
  _ = napi_get_cb_info(env, info, &argc, &argv, nil, nil)
  guard argc >= 1, let callback = argv[0] else {
    _ = napi_throw_error(env, nil, "start: нужен обработчик событий")
    return nil
  }
  current?.stop()
  current = nil
  var resourceName: NapiValue?
  _ = napi_create_string_utf8(env, "system-audio", 12, &resourceName)
  var tsfn: NapiThreadsafeFunction?
  let status = napi_create_threadsafe_function(env, callback, nil, resourceName, maxQueuedEvents, 1, nil, nil, nil, callJs, &tsfn)
  guard status == 0, let tsfn else {
    _ = napi_throw_error(env, nil, "start: не удалось создать очередь событий")
    return nil
  }
  let capture = Capture(tsfn: tsfn)
  current = capture
  capture.start()
  return nil
}

private let stopFn: NapiCallback = { _, _ in
  current?.stop()
  current = nil
  return nil
}

@_cdecl("napi_register_module_v1")
public func napiRegisterModule(_ env: OpaquePointer?, _ exports: OpaquePointer?) -> OpaquePointer? {
  var start: NapiValue?
  var stop: NapiValue?
  _ = napi_create_function(env, "start", 5, startFn, nil, &start)
  _ = napi_create_function(env, "stop", 4, stopFn, nil, &stop)
  _ = napi_set_named_property(env, exports, "start", start)
  _ = napi_set_named_property(env, exports, "stop", stop)
  return exports
}
