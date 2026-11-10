import { CHECK_CONTROL_COLOR, CHECK_FILL_COLOR, COLOR_TOLERANCE } from '../../shared/check-colors';
import type { CheckResult } from '../../shared/ipc';
import { countColorShare, decide, osSupport, toFractionRect, toFrameRect, type PixelRect } from './analyze';

export interface CheckFrame {
  bitmap: Uint8Array;
  width: number;
  height: number;
  order: 'bgra' | 'rgba';
  toPreview(): string;
}

export interface CheckDisplay {
  id: number;
  bounds: PixelRect;
  workArea?: PixelRect;
  scaleFactor?: number;
}

/** Что самопроверке нужно от окна. Реализует WindowManager. */
export interface CheckWindow {
  isVisible(): boolean;
  toggle(): void;
  hide(): void;
  setCheckFill(on: boolean): void;
  whenFillPainted(): Promise<boolean>;
  getBounds(): PixelRect;
  getDisplay(): CheckDisplay;
  showControlWindow(): Promise<PixelRect>;
  hideControlWindow(): void;
}

export interface CheckDeps {
  window: CheckWindow;
  platform: string;
  release: string;
  /** Статус разрешения на запись экрана. Спрашивается только на macOS. */
  permission(): string;
  /** Просит ОС показать запрос и внести приложение в список разрешений. */
  requestPermission?(): void;
  capture(display: CheckDisplay): Promise<CheckFrame>;
  onResult?(result: CheckResult): void;
  settleMs?: number;
  /** Общий предел на всю проверку, от заливки до кадра. */
  checkTimeoutMs?: number;
}

export interface CheckService {
  run(): Promise<CheckResult>;
  last(): CheckResult | null;
}

const DEFAULT_SETTLE_MS = 250;
const DEFAULT_CHECK_TIMEOUT_MS = 15_000;
/** На macOS 26 первый за запуск захват сам растит окно вверх на столько. */
const CAPTURE_GROWTH_PX = 32;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Step = <T>(promise: Promise<T>) => Promise<T>;

/**
 * Предел на всю работу. Шаг, ответивший после предела, дальше работу не пускает:
 * окно к этому времени уже возвращено, и новые окна открывать нельзя.
 */
function withinLimit<T>(ms: number, work: (step: Step) => Promise<T>): Promise<T> {
  let expired = false;
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new Error('check timeout'));
    }, ms);
  });
  const step: Step = async (promise) => {
    const value = await promise;
    if (expired) throw new Error('check timeout');
    return value;
  };
  return Promise.race([work(step), limit]).finally(() => clearTimeout(timer));
}

/**
 * Окно на том же месте; допускается только рост от самого захвата. Обычно вверх, но окно у верхнего
 * края система останавливает на границе рабочей области, и остаток роста уходит вниз.
 */
function samePlace(before: PixelRect, after: PixelRect, workAreaTop: number | undefined): boolean {
  const growth = after.height - before.height;
  const upward = after.y === before.y - growth;
  const stoppedAtTop = after.y === workAreaTop && after.y <= before.y && after.y + after.height >= before.y + before.height;
  return after.x === before.x && after.width === before.width && growth >= 0 && growth <= CAPTURE_GROWTH_PX && (upward || stoppedAtTop);
}

function attempt(step: () => void): void {
  try {
    step();
  } catch (error) {
    console.error('Самопроверка: не удалось вернуть окно в прежний вид', error);
  }
}

export function createCheckService(deps: CheckDeps): CheckService {
  const { window: win, platform, release } = deps;
  const settleMs = deps.settleMs ?? DEFAULT_SETTLE_MS;
  const checkTimeoutMs = deps.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const { supported, caveatSck } = osSupport(platform, release);

  let lastResult: CheckResult | null = null;
  let running: Promise<CheckResult> | null = null;

  const failed = (reason: 'capture-failed' | 'no-permission'): CheckResult => ({ status: 'unverified', reason, caveatSck });

  function analyzeFrame(frame: CheckFrame, windowBounds: PixelRect, controlBounds: PixelRect, display: CheckDisplay): CheckResult {
    if (frame.width <= 0 || frame.height <= 0 || frame.bitmap.length < frame.width * frame.height * 4) {
      return failed('capture-failed');
    }
    const windowRect = toFrameRect(windowBounds, display.bounds, frame.width, frame.height);
    const controlRect = toFrameRect(controlBounds, display.bounds, frame.width, frame.height);
    const share = (rect: PixelRect, color: typeof CHECK_FILL_COLOR) =>
      countColorShare(frame.bitmap, frame.width, frame.height, rect, color, frame.order, COLOR_TOLERANCE);
    const windowShare = share(windowRect, CHECK_FILL_COLOR);
    const verdict = decide({ windowShare, controlShare: share(controlRect, CHECK_CONTROL_COLOR) });

    const result: CheckResult = {
      status: verdict,
      reason: verdict === 'visible' ? 'captured' : verdict === 'protected' ? 'ok' : 'control-missing',
      capturedShare: windowShare,
      windowRect: toFractionRect(windowRect, frame.width, frame.height),
      caveatSck,
    };
    // Окно вне кадра: искать заливку было негде, «не видно» здесь ничего бы не значило.
    const onFrame =
      windowRect.x < frame.width && windowRect.y < frame.height && windowRect.x + windowRect.width > 0 && windowRect.y + windowRect.height > 0;
    if (verdict === 'protected' && !onFrame) return failed('capture-failed');

    result.framePreview = frame.toPreview();
    return result;
  }

  async function captureAndAnalyze(wasVisible: boolean, step: Step): Promise<CheckResult> {
    if (!wasVisible) win.toggle();
    if (!win.isVisible()) return failed('capture-failed');
    win.setCheckFill(true);
    // Без заливки на экране кадр не доказывает ничего: пойманное окно дало бы ложный зелёный.
    if (!(await step(win.whenFillPainted()))) return failed('capture-failed');

    const controlBounds = await step(win.showControlWindow());
    const windowBounds = win.getBounds();
    const display = win.getDisplay();
    await step(sleep(settleMs));
    const frame = await step(deps.capture(display));
    // Окно могли скрыть или сдвинуть, пока шёл захват: тогда заливки нет там, где её искали.
    if (!win.isVisible() || win.getDisplay().id !== display.id || !samePlace(windowBounds, win.getBounds(), display.workArea?.y)) {
      return failed('capture-failed');
    }
    return analyzeFrame(frame, windowBounds, controlBounds, display);
  }

  async function perform(): Promise<CheckResult> {
    if (!supported) return { status: 'unsupported', reason: 'os-too-old', caveatSck };

    let wasVisible: boolean | null = null;
    try {
      if (platform === 'darwin' && deps.permission() !== 'granted') {
        deps.requestPermission?.();
        return failed('no-permission');
      }
      const visible = win.isVisible();
      wasVisible = visible;
      return await withinLimit(checkTimeoutMs, (step) => captureAndAnalyze(visible, step));
    } catch (error) {
      console.error('Самопроверка: проверка не завершилась', error);
      return failed('capture-failed');
    } finally {
      if (wasVisible !== null) {
        attempt(() => win.hideControlWindow());
        attempt(() => win.setCheckFill(false));
        if (!wasVisible) attempt(() => win.hide());
      }
    }
  }

  function notify(result: CheckResult): void {
    try {
      deps.onResult?.(result);
    } catch (error) {
      console.error('Самопроверка: итог не доставлен', error);
    }
  }

  return {
    run() {
      if (running) return running;
      notify({ status: 'checking', reason: 'ok', caveatSck });
      running = perform()
        .then((result) => {
          lastResult = result;
          notify(result);
          return result;
        })
        .finally(() => {
          running = null;
        });
      return running;
    },
    last: () => lastResult,
  };
}
