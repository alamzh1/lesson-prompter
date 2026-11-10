import { join } from 'node:path';
import { app, BrowserWindow, screen, type Display } from 'electron';
import { CHECK_CONTROL_COLOR, CHECK_FILL_COLOR, COLOR_TOLERANCE, rgbToCss } from '../shared/check-colors';
import { IpcChannel, type CheckResult, type HotkeyAction, type WindowState } from '../shared/ipc';
import { countColorShare } from './invisibility/analyze';
import type { CheckWindow } from './invisibility/check-service';
import type { CompactPanel } from '../shared/session';
import type { SettingsService } from './settings';
import {
  clampOpacity,
  COMPACT_MIN,
  compactBounds,
  CONTROL_WINDOW_SIZE,
  controlWindowPosition,
  defaultBounds,
  overlayWindowOptions,
  restoreBounds,
  settingsWindowOptions,
  WINDOW_MIN,
  type Rect,
} from './window-geometry';

const SAVE_BOUNDS_DELAY_MS = 300;
const FILL_PAINT_TIMEOUT_MS = 2000;
const FILL_PAINT_POLL_MS = 50;
const RENDERER_RESTART_DELAY_MS = 200;
// Падающий при каждом старте интерфейс не должен крутиться вечно.
const RENDERER_RESTART_LIMIT = 5;
const RENDERER_RESTART_WINDOW_MS = 60_000;

export interface WindowManagerDeps {
  settings: SettingsService;
  platform: string;
  preloadPath: string;
  rendererDir: string;
  /** Смена состояния окна: для значка в строке меню. */
  onChange?(): void;
  /** Нагрузочный прогон: окно рисуется как обычно, но невидимо, не поверх других, не ловит мышь и фокус. */
  inert?: boolean;
}

function overlayWebPreferences(preload: string) {
  return { preload, contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true } as const;
}

function raiseAboveEverything(win: BrowserWindow, platform: string): void {
  win.setAlwaysOnTop(true, 'screen-saver');
  if (platform === 'darwin') {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  }
}

export class WindowManager implements CheckWindow {
  private win: BrowserWindow | null = null;
  private controlWin: BrowserWindow | null = null;
  private settingsWin: BrowserWindow | null = null;
  private quitting = false;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private boundsBeforeCheck: Rect | null = null;
  private rendererRestarts: number[] = [];
  /** Полоска сеанса. Пока она есть, настройка bounds не трогается: там лежат полные размеры. */
  private compact: { panel: CompactPanel; origin?: { x: number; y: number } } | null = null;
  /** Счётчик программных смен геометрии: снимок не должен откатывать то, что случилось во время него. */
  private layoutRevision = 0;
  private layoutTarget: Rect | null = null;
  private capturing = 0;
  private state: WindowState;
  /** Порядок ключевых шагов жизни окна: по нему тест проверяет, что защита включена до показа. */
  readonly lifecycle: string[] = [];

  constructor(private readonly deps: WindowManagerDeps) {
    this.state = { opacity: clampOpacity(deps.settings.get().opacity), clickThrough: false, hotkeyFailures: [], checkFill: false };
  }

  async create(): Promise<void> {
    const { platform, settings } = this.deps;
    const bounds = this.boundsForCurrentDisplays(settings.get().bounds);
    const win = new BrowserWindow({
      ...overlayWindowOptions(platform),
      ...bounds,
      webPreferences: overlayWebPreferences(this.deps.preloadPath),
    });
    this.win = win;

    // Защита от захвата ставится раньше всего остального и больше никогда не снимается.
    win.setContentProtection(true);
    this.lifecycle.push('content-protection');
    if (this.deps.inert) {
      win.setOpacity(0);
      win.setIgnoreMouseEvents(true);
      win.setFocusable(false);
      // Перекрытое чужими окнами окно перестало бы рисоваться, а на уроке оно видно: замер должен включать отрисовку.
      win.webContents.setBackgroundThrottling(false);
    } else {
      raiseAboveEverything(win, platform);
      win.setOpacity(this.state.opacity / 100);
    }

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    this.restartRendererOnCrash(win);
    win.on('close', (event) => {
      if (this.quitting) return;
      event.preventDefault();
      this.hide();
    });
    win.on('closed', () => {
      this.win = null;
    });
    // Видимость может поменяться не только нашими вызовами (система, закрытие окна): меню значка следует за самим окном.
    win.on('show', () => this.deps.onChange?.());
    win.on('hide', () => this.deps.onChange?.());
    win.on('move', () => this.scheduleSaveBounds());
    win.on('resize', () => this.scheduleSaveBounds());
    win.on('moved', () => {
      if (!this.compact || this.capturing > 0) return;
      const { x, y } = win.getBounds();
      this.compact.origin = { x, y };
    });
    screen.on('display-removed', () => this.bringBackOnScreen());
    screen.on('display-metrics-changed', () => this.bringBackOnScreen());

    await win.loadFile(join(this.deps.rendererDir, 'index.html'));
    this.showInactive();
  }

  prepareToQuit(): void {
    this.quitting = true;
    this.saveBoundsNow();
    this.hideControlWindow();
    this.settingsWin?.destroy();
  }

  isVisible(): boolean {
    return this.win?.isVisible() ?? false;
  }

  toggle(): void {
    if (this.isVisible()) this.hide();
    else this.showInactive();
  }

  hide(): void {
    this.win?.hide();
    this.lifecycle.push('hide');
    this.deps.onChange?.();
  }

  /** Показать, ничего не трогая: ответ должен быть виден, а фокус остаётся у чужого приложения. */
  ensureVisible(): void {
    if (!this.isVisible()) this.showInactive();
  }

  /** Быстрый вопрос: окно видно, мышь не проходит сквозь него, ввод с клавиатуры идёт в поле. */
  focusInput(): void {
    const win = this.win;
    if (!win) return;
    if (this.state.clickThrough) this.toggleClickThrough();
    if (!win.isVisible()) {
      this.lifecycle.push('show');
      win.show();
    }
    win.focus();
    win.webContents.focus();
    this.deps.onChange?.();
    this.sendHotkey('focus-input');
  }

  /**
   * Вернуть ввод предыдущему приложению. На macOS панель не делала приложение активным, так что
   * активным остаётся чужое: достаточно снять с панели статус ключевого окна.
   */
  releaseFocus(): void {
    const win = this.win;
    if (!win) return;
    if (this.deps.platform === 'darwin') {
      win.hide();
      win.showInactive();
      raiseAboveEverything(win, this.deps.platform);
    } else {
      win.blur();
    }
  }

  sendHotkey(action: HotkeyAction): void {
    this.win?.webContents.send(IpcChannel.hotkey, action);
  }

  send(channel: string, payload: unknown): void {
    this.win?.webContents.send(channel, payload);
  }

  /** Только окну настроек: ход установки движка показывает оно. */
  sendToSettings(channel: string, payload: unknown): void {
    this.settingsWin?.webContents.send(channel, payload);
  }

  async openSettings(): Promise<void> {
    if (this.settingsWin) {
      this.settingsWin.show();
      this.settingsWin.focus();
      return;
    }
    const { platform } = this.deps;
    const workArea = this.getDisplay().workArea;
    const options = settingsWindowOptions(platform);
    const win = new BrowserWindow({
      ...options,
      x: workArea.x + Math.round((workArea.width - options.width) / 2),
      y: workArea.y + Math.round((workArea.height - options.height) / 2),
      webPreferences: overlayWebPreferences(this.deps.preloadPath),
    });
    this.settingsWin = win;
    // Как и у оверлея: защита раньше всего остального и навсегда.
    win.setContentProtection(true);
    this.lifecycle.push('settings-content-protection');
    raiseAboveEverything(win, platform);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    this.restartRendererOnCrash(win, 'settings');
    win.on('closed', () => {
      if (this.settingsWin === win) this.settingsWin = null;
    });
    await win.loadFile(join(this.deps.rendererDir, 'index.html'), { hash: 'settings' });
    if (win.isDestroyed()) return;
    this.lifecycle.push('settings-show');
    win.show();
    win.focus();
  }

  closeSettings(): void {
    this.settingsWin?.close();
  }

  isSettingsOpen(): boolean {
    return this.settingsWin !== null;
  }

  /**
   * Системный диалог выбора файла — обычное окно: поверх всех оно не встанет и само не получит ввод.
   * На время диалога окно опускается, а приложение становится активным; потом всё возвращается.
   */
  async aroundDialog<T>(work: () => Promise<T>): Promise<T> {
    const { platform } = this.deps;
    this.win?.setAlwaysOnTop(false);
    if (platform === 'darwin') app.focus({ steal: true });
    try {
      return await work();
    } finally {
      if (this.win) raiseAboveEverything(this.win, platform);
    }
  }

  /** Только для теста падения. */
  crashRenderer(): void {
    this.win?.webContents.forcefullyCrashRenderer();
  }

  /** Захват может сам менять размер окна (см. setCheckFill): вокруг снимка геометрия не должна поехать. */
  async keepingBounds<T>(work: () => Promise<T>): Promise<T> {
    const before = this.win?.getBounds();
    const revision = this.layoutRevision;
    this.capturing++;
    try {
      return await work();
    } finally {
      this.capturing--;
      // Во время снимка окно могло законно поменяться (ответ раскрылся, сеанс завершён): откат вернул бы старое.
      const target = revision === this.layoutRevision ? before : (this.layoutTarget ?? before);
      const after = this.win?.getBounds();
      if (target && after && (target.width !== after.width || target.height !== after.height)) this.win?.setBounds(target);
    }
  }

  /**
   * Полоска сеанса. Полные размеры пишутся в настройки до сжатия и в режиме полоски больше не пишутся,
   * поэтому ни выход, ни падение их не теряют. Сквозные клики снимаются: иначе полоску не нажать.
   */
  setCompact(on: boolean): void {
    const win = this.win;
    if (!win || on === (this.compact !== null)) return;
    if (this.state.clickThrough) this.toggleClickThrough();
    if (on) {
      this.saveBoundsNow();
      this.compact = { panel: 'bar' };
      // Минимум окна сначала: иначе setBounds упрётся в него.
      win.setMinimumSize(COMPACT_MIN.width, COMPACT_MIN.height);
      win.setResizable(false);
      this.applyCompactLayout();
    } else {
      this.compact = null;
      win.setResizable(true);
      win.setMinimumSize(WINDOW_MIN.width, WINDOW_MIN.height);
      this.setLayout(this.boundsForCurrentDisplays(this.deps.settings.get().bounds));
    }
    this.lifecycle.push(on ? 'compact-on' : 'compact-off');
    this.deps.onChange?.();
  }

  setCompactPanel(panel: CompactPanel): void {
    if (!this.compact || this.compact.panel === panel) return;
    this.compact.panel = panel;
    this.applyCompactLayout();
  }

  isCompact(): boolean {
    return this.compact !== null;
  }

  /** После нажатия мышью панель стала ключевым окном: ввод возвращается созвону. Без фокуса ничего не делает. */
  releaseFocusIfHeld(): void {
    if (this.win?.isFocused()) this.releaseFocus();
  }

  toggleClickThrough(): void {
    if (!this.win) return;
    const clickThrough = !this.state.clickThrough;
    this.win.setIgnoreMouseEvents(clickThrough);
    this.patchState({ clickThrough });
  }

  isClickThrough(): boolean {
    return this.state.clickThrough;
  }

  setOpacity(percent: unknown): number {
    const opacity = clampOpacity(percent);
    // Во время проверки окно непрозрачно: новое значение применится, когда заливка снимется.
    if (!this.state.checkFill) this.win?.setOpacity(opacity / 100);
    this.deps.settings.update({ opacity });
    this.patchState({ opacity });
    return opacity;
  }

  getState(): WindowState {
    return { ...this.state };
  }

  setHotkeyFailures(hotkeyFailures: string[]): void {
    this.patchState({ hotkeyFailures });
  }

  getBounds(): Rect {
    return this.requireWindow().getBounds();
  }

  getDisplay(): Display {
    return screen.getDisplayMatching(this.getBounds());
  }

  /** Заливка контрольным цветом и временная полная непрозрачность. В настройки это не пишется. */
  setCheckFill(on: boolean): void {
    if (this.state.checkFill === on) return;
    if (on) {
      this.boundsBeforeCheck = this.win?.getBounds() ?? null;
    } else if (this.boundsBeforeCheck) {
      // На macOS 26 первый за запуск захват desktopCapturer сам растит окно на 32 px вверх.
      this.win?.setBounds(this.boundsBeforeCheck);
      this.boundsBeforeCheck = null;
    }
    this.win?.setOpacity(on ? 1 : this.state.opacity / 100);
    this.patchState({ checkFill: on });
  }

  /** Ждём, пока заливка действительно появится в содержимом окна, а не только будет запрошена. */
  async whenFillPainted(): Promise<boolean> {
    const win = this.requireWindow();
    const deadline = Date.now() + FILL_PAINT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const image = await win.webContents.capturePage();
      const { width, height } = image.getSize();
      const whole = { x: 0, y: 0, width, height };
      if (!image.isEmpty() && countColorShare(image.toBitmap(), width, height, whole, CHECK_FILL_COLOR, 'bgra', COLOR_TOLERANCE) >= 0.5) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, FILL_PAINT_POLL_MS));
    }
    return false;
  }

  /** Маленькое незащищённое окно другого цвета: доказательство, что кадр настоящий. */
  async showControlWindow(): Promise<Rect> {
    this.hideControlWindow();
    const { platform } = this.deps;
    const position = controlWindowPosition(this.getDisplay().workArea, this.getBounds(), CONTROL_WINDOW_SIZE);
    const css = rgbToCss(CHECK_CONTROL_COLOR);
    const control = new BrowserWindow({
      ...position,
      width: CONTROL_WINDOW_SIZE,
      height: CONTROL_WINDOW_SIZE,
      show: false,
      frame: false,
      hasShadow: false,
      roundedCorners: false,
      resizable: false,
      movable: false,
      focusable: false,
      skipTaskbar: true,
      backgroundColor: css,
      ...(platform === 'darwin' ? { type: 'panel' as const } : {}),
      ...(platform === 'win32' ? { type: 'toolbar' as const } : {}),
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    this.controlWin = control;
    control.on('closed', () => {
      if (this.controlWin === control) this.controlWin = null;
    });
    raiseAboveEverything(control, platform);
    await control.loadURL(`data:text/html,<!doctype html><html style="background:${encodeURIComponent(css)};height:100%"></html>`);
    control.showInactive();
    return control.getBounds();
  }

  hideControlWindow(): void {
    this.controlWin?.destroy();
    this.controlWin = null;
  }

  isControlWindowOpen(): boolean {
    return this.controlWin !== null;
  }

  controlBounds(): Rect | null {
    return this.controlWin?.getBounds() ?? null;
  }

  sendCheckResult(result: CheckResult): void {
    this.win?.webContents.send(IpcChannel.checkResult, result);
  }

  /** Окно и его защита живут в main и падения не замечают: заново грузится только содержимое. */
  private restartRendererOnCrash(win: BrowserWindow, hash?: string): void {
    win.webContents.on('render-process-gone', (_event, details) => {
      if (this.quitting || win.isDestroyed()) return;
      console.error('Процесс интерфейса завершился:', details.reason);
      const now = Date.now();
      this.rendererRestarts = [...this.rendererRestarts.filter((at) => now - at < RENDERER_RESTART_WINDOW_MS), now];
      if (this.rendererRestarts.length > RENDERER_RESTART_LIMIT) {
        console.error('Интерфейс падает снова и снова, перезапуск остановлен');
        return;
      }
      this.lifecycle.push('renderer-restart');
      setTimeout(() => {
        if (win.isDestroyed()) return;
        win.loadFile(join(this.deps.rendererDir, 'index.html'), hash ? { hash } : {}).catch((error: unknown) => {
          console.error('Интерфейс не перезапустился', error);
        });
      }, RENDERER_RESTART_DELAY_MS);
    });
  }

  private showInactive(): void {
    this.win?.showInactive();
    this.lifecycle.push('show');
    this.deps.onChange?.();
  }

  private requireWindow(): BrowserWindow {
    if (!this.win) throw new Error('Окно не создано');
    return this.win;
  }

  private patchState(patch: Partial<WindowState>): void {
    this.state = { ...this.state, ...patch };
    this.win?.webContents.send(IpcChannel.windowState, this.getState());
    this.deps.onChange?.();
  }

  private boundsForCurrentDisplays(saved: Rect | undefined): Rect {
    const primary = screen.getPrimaryDisplay();
    const displays = [primary, ...screen.getAllDisplays().filter((d) => d.id !== primary.id)];
    return restoreBounds(saved, displays, defaultBounds(primary.workArea));
  }

  private applyCompactLayout(): void {
    if (this.compact) this.setLayout(compactBounds(this.getDisplay().workArea, this.compact.panel, this.compact.origin));
  }

  private setLayout(bounds: Rect): void {
    this.layoutRevision++;
    this.layoutTarget = bounds;
    if (this.boundsBeforeCheck) this.boundsBeforeCheck = bounds;
    this.win?.setBounds(bounds);
  }

  private bringBackOnScreen(): void {
    if (!this.win) return;
    if (this.compact) {
      this.applyCompactLayout();
      return;
    }
    const current = this.win.getBounds();
    const next = this.boundsForCurrentDisplays(current);
    if (next.x !== current.x || next.y !== current.y || next.width !== current.width || next.height !== current.height) {
      this.win.setBounds(next);
    }
  }

  private scheduleSaveBounds(): void {
    if (this.compact) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.saveBoundsNow(), SAVE_BOUNDS_DELAY_MS);
  }

  private saveBoundsNow(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (this.win && !this.compact) this.deps.settings.update({ bounds: this.boundsBeforeCheck ?? this.win.getBounds() });
  }
}
