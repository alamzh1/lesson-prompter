import type { NativeImage } from 'electron';
import type { ScreenSkipReason } from '../shared/ipc';

export interface CapturedScreen {
  jpegBase64: string;
  width: number;
  height: number;
}

export class ScreenError extends Error {
  constructor(readonly code: ScreenSkipReason) {
    super(code);
    this.name = 'ScreenError';
  }
}

export const SCREEN_MAX_WIDTH = 1600;
export const SCREEN_JPEG_QUALITY = 70;
/**
 * Предел захвата. Цель первого токена со снимком 3,5 с: через 3 с она уже сорвана, ждать снимок дальше незачем,
 * ответ важнее. Обычный захват идёт доли секунды, поэтому рабочий, но медленный кадр предел не отбрасывает.
 */
export const SCREEN_CAPTURE_TIMEOUT_MS = 3000;

export function scaledSize(width: number, height: number, maxWidth = SCREEN_MAX_WIDTH): { width: number; height: number } {
  if (width <= maxWidth) return { width, height };
  return { width: maxWidth, height: Math.round((height * maxWidth) / width) };
}

export interface ScreenSource {
  display_id: string;
  thumbnail: NativeImage;
}

export interface ScreenDeps {
  permission(): string;
  getSources(size: { width: number; height: number }): Promise<ScreenSource[]>;
  primaryDisplay(): { id: number; size: { width: number; height: number }; scaleFactor: number };
  timeoutMs?: number;
}

function withinLimit<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('capture timeout')), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/** Снимок основного монитора. Только в памяти: на диск ничего не пишется. */
export function createScreenService(deps: ScreenDeps): { capturePrimary(): Promise<CapturedScreen> } {
  return {
    async capturePrimary() {
      if (deps.permission() !== 'granted') throw new ScreenError('no-screen-permission');
      const display = deps.primaryDisplay();
      const target = scaledSize(Math.round(display.size.width * display.scaleFactor), Math.round(display.size.height * display.scaleFactor));
      let sources: ScreenSource[];
      try {
        // Поздний кадр никому не отдаётся: результат зависшего вызова просто пропадает.
        sources = await withinLimit(deps.getSources(target), deps.timeoutMs ?? SCREEN_CAPTURE_TIMEOUT_MS);
      } catch {
        throw new ScreenError('screen-failed');
      }
      const source = sources.find((s) => s.display_id === String(display.id)) ?? (sources.length === 1 ? sources[0] : undefined);
      if (!source || source.thumbnail.isEmpty()) throw new ScreenError('screen-failed');
      const size = source.thumbnail.getSize();
      const image = size.width > SCREEN_MAX_WIDTH ? source.thumbnail.resize(scaledSize(size.width, size.height)) : source.thumbnail;
      const { width, height } = image.getSize();
      return { jpegBase64: image.toJPEG(SCREEN_JPEG_QUALITY).toString('base64'), width, height };
    },
  };
}
