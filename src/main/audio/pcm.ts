import type { AudioLevel } from '../../shared/audio';

const FULL_SCALE = 32768;
const FLOOR_DB = -60;

/** Уровень для индикатора: RMS в децибелах, шкала от -60 дБ (0) до 0 дБ (1). Так тихая речь видна. */
export function levelFromPcm(pcm: Int16Array): number {
  if (pcm.length === 0) return 0;
  let sum = 0;
  for (const sample of pcm) sum += sample * sample;
  const rms = Math.sqrt(sum / pcm.length) / FULL_SCALE;
  if (rms === 0) return 0;
  const db = 20 * Math.log10(rms);
  return Math.min(1, Math.max(0, 1 - db / FLOOR_DB));
}

/** Индикатор шириной 28 пикселей: уровень меняется заметно только с целого шага. */
export const LEVEL_STEPS = 28;

/**
 * Что отправлять окну: уровень с точностью до шага, и только если шаг сменился. Остальное не изменило бы ни пикселя,
 * а окно и GPU перерисовывались бы зря. Состояние на источник: один экземпляр на всё приложение.
 */
export function createLevelGate(steps = LEVEL_STEPS): (level: AudioLevel) => AudioLevel | null {
  const last = new Map<AudioLevel['source'], number>();
  return ({ source, level }) => {
    const rounded = Math.round(level * steps) / steps;
    if (last.get(source) === rounded) return null;
    last.set(source, rounded);
    return { source, level: rounded };
  };
}

/** Источники отдают куски любой длины, а дальше по конвейеру идут кадры ровно по `size` отсчётов. */
export function createFrameAssembler(size: number, emit: (frame: Int16Array) => void): (chunk: Int16Array) => void {
  let frame = new Int16Array(size);
  let filled = 0;
  return (chunk) => {
    let offset = 0;
    while (offset < chunk.length) {
      const take = Math.min(size - filled, chunk.length - offset);
      frame.set(chunk.subarray(offset, offset + take), filled);
      filled += take;
      offset += take;
      if (filled === size) {
        emit(frame);
        frame = new Int16Array(size);
        filled = 0;
      }
    }
  };
}

/** Простой WAV (PCM 16 бит) — только образцы для тестов и подставной источник. */
export function readWav(bytes: Uint8Array): { sampleRate: number; channels: number; pcm: Int16Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(bytes[at] ?? 0, bytes[at + 1] ?? 0, bytes[at + 2] ?? 0, bytes[at + 3] ?? 0);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('Не WAV');
  let sampleRate = 0;
  let channels = 0;
  for (let at = 12; at + 8 <= bytes.length; ) {
    const size = view.getUint32(at + 4, true);
    if (tag(at) === 'fmt ') {
      if (view.getUint16(at + 8 + 14, true) !== 16) throw new Error('Нужен PCM 16 бит');
      channels = view.getUint16(at + 8 + 2, true);
      sampleRate = view.getUint32(at + 8 + 4, true);
    } else if (tag(at) === 'data') {
      const pcm = new Int16Array(Math.floor(size / 2));
      for (let i = 0; i < pcm.length; i++) pcm[i] = view.getInt16(at + 8 + i * 2, true);
      return { sampleRate, channels, pcm };
    }
    at += 8 + size + (size % 2);
  }
  throw new Error('В WAV нет данных');
}
