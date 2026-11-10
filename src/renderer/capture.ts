import { SAMPLE_RATE, type AudioDevice, type AudioSource, type CaptureCommand, type CaptureReply } from '../shared/audio';

// Страница скрытого окна захвата. Звук живёт только здесь и в main: на диск он не пишется, интерфейс его не видит.

interface CaptureBridge {
  onCommand(cb: (command: CaptureCommand) => void): void;
  reply(reply: CaptureReply): void;
  pcm(source: AudioSource, buffer: ArrayBuffer): void;
  ended(source: AudioSource): void;
}

const bridge = (window as unknown as { captureBridge: CaptureBridge }).captureBridge;

interface Running {
  context: AudioContext;
  stream: MediaStream;
}

const running = new Map<AudioSource, Running>();

function release(item: Running): void {
  item.stream.getTracks().forEach((track) => {
    track.onended = null;
    track.stop();
  });
  void item.context.close();
}

async function pipe(source: AudioSource, stream: MediaStream): Promise<void> {
  const audio = stream.getAudioTracks();
  if (audio.length === 0) {
    stream.getTracks().forEach((track) => track.stop());
    throw new DOMException('Нет звуковой дорожки', 'NotFoundError');
  }
  // Chromium сам приводит поток к частоте контекста.
  const context = new AudioContext({ sampleRate: SAMPLE_RATE });
  try {
    await context.audioWorklet.addModule(new URL('./pcm-worklet.js', document.baseURI).href);
    const node = new AudioWorkletNode(context, 'pcm-frames', {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: 1,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
    });
    node.port.onmessage = (event: MessageEvent<ArrayBuffer>) => bridge.pcm(source, event.data);
    context.createMediaStreamSource(stream).connect(node);
    await context.resume();
  } catch (error) {
    stream.getTracks().forEach((track) => track.stop());
    void context.close();
    throw error;
  }
  audio.forEach((track) => {
    track.onended = () => bridge.ended(source);
  });
  running.set(source, { context, stream });
}

async function startDevice(source: AudioSource, deviceId: string | undefined): Promise<void> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      channelCount: 1,
      // Эхоподавление убирает из микрофона голос ученика из колонок; для устройства ученика обработка только портит сигнал.
      echoCancellation: source === 'teacher',
      noiseSuppression: source === 'teacher',
      autoGainControl: false,
    },
    video: false,
  });
  await pipe(source, stream);
}

async function startLoopback(source: AudioSource): Promise<void> {
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  // Видео система требует вместе со звуком. Кадры не нужны и никуда не идут.
  stream.getVideoTracks().forEach((track) => {
    track.stop();
    stream.removeTrack(track);
  });
  await pipe(source, stream);
}

async function listDevices(): Promise<AudioDevice[]> {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices
    .filter((device) => device.kind === 'audioinput' && device.deviceId && device.deviceId !== 'default' && device.deviceId !== 'communications')
    .map((device) => ({ id: device.deviceId, label: device.label }));
}

function stopAll(): void {
  running.forEach(release);
  running.clear();
}

async function handle(command: CaptureCommand): Promise<CaptureReply> {
  switch (command.type) {
    case 'list':
      return { id: command.id, devices: await listDevices() };
    case 'start-device':
      await startDevice(command.source, command.deviceId);
      return { id: command.id };
    case 'start-loopback':
      await startLoopback(command.source);
      return { id: command.id };
    case 'stop':
      stopAll();
      return { id: command.id };
  }
}

bridge.onCommand((command) => {
  handle(command).then(bridge.reply, (error: unknown) => {
    bridge.reply({ id: command.id, errorName: error instanceof Error ? error.name : 'Error' });
  });
});
