// Отдельный процесс движка (utilityProcess). Здесь и только здесь загружается нативный модуль sherpa-onnx и живёт модель.
// Распознавание занимает этот процесс целиком и не задевает main; его конец отдаёт системе всю память модели.
import { createRequire } from 'node:module';
import { gigaamRecognizerConfig, type GigaamReply, type GigaamRequest } from './gigaam-recognizer';

interface Stream {
  acceptWaveform(wave: { sampleRate: number; samples: Float32Array }): void;
}
interface Recognizer {
  createStream(hotwords?: string): Stream;
  decode(stream: Stream): void;
  getResult(stream: Stream): { text: string };
}
interface Sherpa {
  OfflineRecognizer: new (config: unknown) => Recognizer;
}

const SAMPLE_RATE = 16_000;
const send = (reply: GigaamReply) => process.parentPort.postMessage(reply);
let recognizer: Recognizer | null = null;

process.parentPort.on('message', ({ data }: { data: GigaamRequest }) => {
  if (data.type === 'load') {
    try {
      const sherpa = createRequire(import.meta.url)('sherpa-onnx-node') as Sherpa;
      recognizer = new sherpa.OfflineRecognizer(gigaamRecognizerConfig(data.modelDir, data.threads));
      send({ type: 'ready' });
    } catch {
      send({ type: 'failed' });
    }
    return;
  }
  try {
    if (!recognizer) throw new Error('модель не загружена');
    const samples = Float32Array.from(data.pcm, (value) => value / 32768);
    const stream = data.hotwords ? recognizer.createStream(data.hotwords) : recognizer.createStream();
    // Свой буфер, не внешний: в Electron внешние буферы запрещены (External buffers are not allowed).
    stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples });
    recognizer.decode(stream);
    send({ type: 'result', id: data.id, text: recognizer.getResult(stream).text });
  } catch {
    send({ type: 'failed', id: data.id });
  }
});
