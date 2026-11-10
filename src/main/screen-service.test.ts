import type { NativeImage } from 'electron';
import { describe, expect, it } from 'vitest';
import { ScreenError } from './hints/hint-service';
import { createScreenService, scaledSize, SCREEN_CAPTURE_TIMEOUT_MS, type ScreenDeps } from './screen-service';

function fakeImage(width: number, height: number, resized: { to?: unknown; quality?: number }): NativeImage {
  return {
    isEmpty: () => width === 0,
    getSize: () => ({ width, height }),
    resize: (size: { width: number; height: number }) => {
      resized.to = size;
      return fakeImage(size.width, size.height, resized);
    },
    toJPEG: (quality: number) => {
      resized.quality = quality;
      return Buffer.from('jpeg');
    },
  } as unknown as NativeImage;
}

const display = { id: 7, size: { width: 1728, height: 1117 }, scaleFactor: 2 };

const deps = (overrides: Partial<ScreenDeps>): ScreenDeps => ({
  permission: () => 'granted',
  getSources: async () => [],
  primaryDisplay: () => display,
  ...overrides,
});

describe('screen-service', () => {
  it('scaledSize: ширина не больше 1600, пропорции те же, меньшие кадры не растягиваются', () => {
    expect(scaledSize(3456, 2234)).toEqual({ width: 1600, height: 1034 });
    expect(scaledSize(1600, 900)).toEqual({ width: 1600, height: 900 });
    expect(scaledSize(1280, 720)).toEqual({ width: 1280, height: 720 });
  });

  it('снимает основной монитор среди нескольких, просит кадр нужного размера, JPEG 70', async () => {
    const log: { to?: unknown; quality?: number } = {};
    let asked: unknown;
    const service = createScreenService(
      deps({
        getSources: async (size) => {
          asked = size;
          return [
            { display_id: '1', thumbnail: fakeImage(0, 0, {}) },
            { display_id: '7', thumbnail: fakeImage(1600, 1034, log) },
          ];
        },
      }),
    );
    const shot = await service.capturePrimary();
    expect(asked).toEqual({ width: 1600, height: 1034 });
    expect(shot).toEqual({ jpegBase64: Buffer.from('jpeg').toString('base64'), width: 1600, height: 1034 });
    expect(log.quality).toBe(70);
  });

  it('если кадр пришёл больше, он уменьшается', async () => {
    const log: { to?: unknown } = {};
    const service = createScreenService(deps({ getSources: async () => [{ display_id: '7', thumbnail: fakeImage(3456, 2234, log) }] }));
    expect((await service.capturePrimary()).width).toBe(1600);
    expect(log.to).toEqual({ width: 1600, height: 1034 });
  });

  it('нет разрешения: понятный код, захват не вызывается', async () => {
    let called = false;
    const service = createScreenService(
      deps({
        permission: () => 'denied',
        getSources: async () => {
          called = true;
          return [];
        },
      }),
    );
    await expect(service.capturePrimary()).rejects.toMatchObject({ code: 'no-screen-permission' });
    expect(called).toBe(false);
  });

  it('пустой кадр, нет источника или сбой захвата: screen-failed', async () => {
    const cases: ScreenDeps['getSources'][] = [
      async () => [{ display_id: '7', thumbnail: fakeImage(0, 0, {}) }],
      async () => [],
      () => Promise.reject(new Error('сбой')),
    ];
    for (const getSources of cases) {
      const error = await createScreenService(deps({ getSources })).capturePrimary().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ScreenError);
      expect((error as ScreenError).code).toBe('screen-failed');
    }
  });

  it('зависший захват: через предел screen-failed, поздний кадр никому не нужен', async () => {
    const service = createScreenService(deps({ getSources: () => new Promise(() => undefined), timeoutMs: 5 }));
    await expect(service.capturePrimary()).rejects.toMatchObject({ code: 'screen-failed' });
  });

  it('предел 3 с: укладывается в цель первого токена со снимком, 3,5 с, при обычном захвате не срабатывает', () => {
    expect(SCREEN_CAPTURE_TIMEOUT_MS).toBe(3000);
  });
});
