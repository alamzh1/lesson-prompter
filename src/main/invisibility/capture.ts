import { desktopCapturer, systemPreferences } from 'electron';
import type { CheckDisplay, CheckFrame } from './check-service';

const PREVIEW_WIDTH = 720;
const PREVIEW_JPEG_QUALITY = 70;

/** Кадр экрана из desktopCapturer. Живёт только в памяти: на диск ничего не пишется. */
export async function captureDisplay(display: CheckDisplay): Promise<CheckFrame> {
  const scale = display.scaleFactor ?? 1;
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: Math.round(display.bounds.width * scale), height: Math.round(display.bounds.height * scale) },
    fetchWindowIcons: false,
  });
  const source = sources.find((s) => s.display_id === String(display.id)) ?? (sources.length === 1 ? sources[0] : undefined);
  if (!source) throw new Error(`Нет источника захвата для дисплея ${display.id}`);

  const image = source.thumbnail;
  const { width, height } = image.getSize();
  return {
    bitmap: image.toBitmap(),
    width,
    height,
    // Порядок каналов nativeImage на macOS и Windows — BGRA (Skia N32).
    order: 'bgra',
    toPreview: () => `data:image/jpeg;base64,${image.resize({ width: PREVIEW_WIDTH }).toJPEG(PREVIEW_JPEG_QUALITY).toString('base64')}`,
  };
}

export function screenPermission(): string {
  return systemPreferences.getMediaAccessStatus('screen');
}

let permissionRequested = false;

/**
 * Первая попытка захвата заставляет macOS показать запрос и внести приложение в список
 * «Запись экрана». Без неё в списке приложения нет. Результат самой попытки не нужен.
 */
export function requestScreenPermissionOnce(): void {
  if (permissionRequested) return;
  permissionRequested = true;
  desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).catch((error: unknown) => {
    console.error('Запрос разрешения на запись экрана не удался', error);
  });
}
