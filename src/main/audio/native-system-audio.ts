import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { AudioErrorCode } from '../../shared/audio';
import { CaptureError, type SystemAudioSource } from './audio-service';

const START_TIMEOUT_MS = 15_000;

interface NativeModule {
  start(onEvent: (name: string, pcm?: Buffer) => void): void;
  stop(): void;
}

function toCode(name: string): AudioErrorCode {
  return name === 'screen-denied' ? 'screen-denied' : 'system-failed';
}

/** Модуль ScreenCaptureKit из native/. null — модуль не собран или не загрузился: приложение работает без него. */
export function loadNativeSystemAudio(path: string): SystemAudioSource | null {
  if (!existsSync(path)) return null;
  let native: NativeModule;
  try {
    native = createRequire(import.meta.url)(path) as NativeModule;
  } catch (error) {
    console.error('Модуль системного звука не загрузился', error);
    return null;
  }
  return {
    start: (onPcm, onError) =>
      new Promise((resolve, reject) => {
        let started = false;
        const timer = setTimeout(() => {
          native.stop();
          reject(new CaptureError('system-failed'));
        }, START_TIMEOUT_MS);
        native.start((name, pcm) => {
          if (name === 'pcm' && pcm) {
            // Буфер Node может лежать в общем пуле с нечётным смещением: Int16Array нужна своя копия.
            onPcm(new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length) as ArrayBuffer));
          } else if (name === 'started') {
            started = true;
            clearTimeout(timer);
            resolve();
          } else if (started) {
            onError(toCode(name));
          } else {
            clearTimeout(timer);
            native.stop();
            reject(new CaptureError(toCode(name)));
          }
        });
      }),
    stop: () => native.stop(),
  };
}
