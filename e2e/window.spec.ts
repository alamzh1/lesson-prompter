import { execFileSync } from 'node:child_process';
import { expect, test, type ElectronApplication } from '@playwright/test';
import { strings } from '../src/renderer/strings';
import { WELCOME_VERSION } from '../src/main/window-geometry';
import { HOTKEYS } from '../src/shared/hotkeys';
import { cgWindows, freshDataDir, frontApp, launch, openCheckPanel, removeDataDir, seam, settled, writeConfig } from './helpers';

const isMac = process.platform === 'darwin';
const dirs: string[] = [];
const apps: ElectronApplication[] = [];

function dir(): string {
  const d = freshDataDir();
  dirs.push(d);
  return d;
}

async function start(dataDir: string, options?: { seam?: boolean }) {
  const launched = await launch(dataDir, options);
  apps.push(launched.app);
  return launched;
}

test.afterEach(async () => {
  for (const app of apps.splice(0)) await app.close().catch(() => undefined);
  for (const d of dirs.splice(0)) removeDataDir(d);
});

const mainWindow = (app: ElectronApplication) =>
  app.evaluate(({ BrowserWindow, screen }) => {
    const w = BrowserWindow.getAllWindows()[0];
    if (!w) throw new Error('нет окна');
    return {
      bounds: w.getBounds(),
      workArea: screen.getPrimaryDisplay().workArea,
      opacity: w.getOpacity(),
      visible: w.isVisible(),
      focused: w.isFocused(),
      alwaysOnTop: w.isAlwaysOnTop(),
      allWorkspaces: w.isVisibleOnAllWorkspaces(),
      contentProtected: w.isContentProtected(),
      pid: process.pid,
    };
  });

test('первый запуск: 800×240 сверху по центру, без рамки, скругление 12 px, полупрозрачная подложка, нет в Dock', async () => {
  const { app, page } = await start(dir());
  const startup = await settled(app);
  const permission = await app.evaluate(({ systemPreferences }) => systemPreferences.getMediaAccessStatus('screen'));
  // Окно у верхнего края упирается в строку меню: рост от первого захвата не должен считаться сдвигом.
  if (permission === 'granted') expect(startup.reason, 'стартовая самопроверка на месте по умолчанию').not.toBe('capture-failed');
  const w = await mainWindow(app);
  expect([w.bounds.width, w.bounds.height]).toEqual([800, 240]);
  expect(Math.abs(w.bounds.x + w.bounds.width / 2 - (w.workArea.x + w.workArea.width / 2))).toBeLessThanOrEqual(1);
  expect(w.bounds.y - w.workArea.y).toBeLessThan(40);
  expect(w.visible).toBe(true);

  const style = await page.locator('[data-testid=overlay]').evaluate((el) => {
    const s = getComputedStyle(el);
    return { radius: s.borderRadius, background: s.backgroundColor };
  });
  expect(style.radius).toBe('12px');
  const alpha = Number(/rgba?\(.*,\s*([\d.]+)\)/.exec(style.background)?.[1] ?? 1);
  expect(alpha).toBeGreaterThan(0);
  expect(alpha).toBeLessThan(1);
  await openCheckPanel(page);
  await expect(page.locator('[data-testid=sample]')).toContainText(strings.sample.heading);

  if (isMac) {
    expect(await app.evaluate(({ app: a }) => a.dock?.isVisible())).toBe(false);
  }
});

test('защита от захвата включена до показа, окно поверх всех, WindowServer это подтверждает', async () => {
  const { app } = await start(dir());
  await settled(app);
  const lifecycle = await seam(app, (s) => s.lifecycle());
  expect(lifecycle.indexOf('content-protection')).toBeGreaterThanOrEqual(0);
  expect(lifecycle.indexOf('content-protection')).toBeLessThan(lifecycle.indexOf('show'));

  const w = await mainWindow(app);
  expect(w.contentProtected).toBe(true);
  expect(w.alwaysOnTop).toBe(true);
  test.skip(!isMac, 'дальше — проверка средствами macOS');
  expect(w.allWorkspaces).toBe(true);
  const overlay = cgWindows(w.pid).find((c) => c.width === 800 && c.height === 240);
  expect(overlay?.sharing, 'kCGWindowSharingState: 0 — закрыто от захвата').toBe(0);
  expect(overlay?.layer, 'уровень screen-saver').toBeGreaterThanOrEqual(1000);
  expect(overlay?.onScreen).toBe(true);
});

test('показ не забирает фокус: активным остаётся другое приложение', async () => {
  test.skip(!isMac, 'активное приложение читается средствами macOS');
  execFileSync('open', ['-a', 'Finder']);
  await expect.poll(frontApp, { timeout: 5000 }).toBe('Finder');

  const { app } = await start(dir());
  await settled(app);
  expect(frontApp(), 'после запуска').toBe('Finder');
  expect((await mainWindow(app)).focused).toBe(false);

  await seam(app, (s) => s.toggle());
  expect(await seam(app, (s) => s.isVisible())).toBe(false);
  await seam(app, (s) => s.toggle());
  expect(await seam(app, (s) => s.isVisible())).toBe(true);
  await new Promise((r) => setTimeout(r, 300));
  expect(frontApp(), 'после showInactive').toBe('Finder');
  expect((await mainWindow(app)).focused).toBe(false);
  // Панель не прячется, когда активно другое приложение.
  expect((await mainWindow(app)).visible).toBe(true);
});

test('показ и скрытие: 20 прогонов, медиана и 90-й перцентиль', async () => {
  const { app } = await start(dir());
  await settled(app);
  const times: number[] = [];
  for (let i = 0; i < 20; i++) times.push(await seam(app, (s) => s.measureToggle()));
  const sorted = [...times].sort((a, b) => a - b);
  const median = sorted[10] ?? Number.NaN;
  const p90 = sorted[18] ?? Number.NaN;
  console.log(`Показ/скрытие, 20 прогонов: медиана ${median.toFixed(2)} мс, p90 ${p90.toFixed(2)} мс, цель ≤ 100 мс. Доставка нажатия самой ОС в замер не входит.`);
  expect(median).toBeLessThanOrEqual(100);
  expect(p90).toBeLessThanOrEqual(100);
});

test('сквозные клики включаются и выключаются, рамка подсвечена, курсор тот же', async () => {
  const { app, page } = await start(dir());
  await settled(app);
  const overlay = page.locator('[data-testid=overlay]');
  const look = () => overlay.evaluate((el) => ({ border: getComputedStyle(el).borderColor, cursor: getComputedStyle(el).cursor }));
  const before = await look();

  await seam(app, (s) => s.toggleClickThrough());
  await expect(overlay).toHaveClass(/overlay-click-through/);
  await expect(page.locator('[data-testid=status]')).toContainText('Сквозные клики включены');
  const on = await look();
  expect(on.border).not.toBe(before.border);
  expect(on.cursor).toBe(before.cursor);
  expect((await page.evaluate(() => window.api.getWindowState())).clickThrough).toBe(true);

  await seam(app, (s) => s.toggleClickThrough());
  await expect(overlay).not.toHaveClass(/overlay-click-through/);
  expect((await page.evaluate(() => window.api.getWindowState())).clickThrough).toBe(false);
});

test('прозрачность: ползунок 30–100 шагом 5, применяется сразу, переживает перезапуск вместе с геометрией', async () => {
  const data = dir();
  const first = await start(data);
  await settled(first.app);
  const slider = first.page.locator('[data-testid=opacity]');
  expect(await slider.evaluate((el: HTMLInputElement) => [el.min, el.max, el.step])).toEqual(['30', '100', '5']);
  await slider.fill('65');
  await expect(first.page.locator('[data-testid=opacity-value]')).toHaveText('65 %');
  await expect.poll(async () => (await mainWindow(first.app)).opacity).toBeCloseTo(0.65, 2);
  expect(await first.page.evaluate(() => window.api.setOpacity(62))).toBe(60);
  expect(await first.page.evaluate(() => window.api.setOpacity(5))).toBe(30);
  expect(await first.page.evaluate(() => window.api.setOpacity(70))).toBe(70);

  const target = { x: 120, y: 140, width: 500, height: 420 };
  await first.app.evaluate(({ BrowserWindow }, b) => BrowserWindow.getAllWindows()[0]?.setBounds(b), target);
  await first.app.close();

  const second = await start(data);
  await settled(second.app);
  const w = await mainWindow(second.app);
  expect(w.bounds).toEqual(target);
  expect(w.opacity).toBeCloseTo(0.7, 2);
  await expect(second.page.locator('[data-testid=opacity-value]')).toHaveText('70 %');
});

test('минимальный размер окна 320×240', async () => {
  const { app } = await start(dir());
  await settled(app);
  const b = await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    w?.setBounds({ width: 100, height: 100 });
    return w?.getBounds();
  });
  expect([b?.width, b?.height]).toEqual([320, 240]);
});

test('испорченный файл настроек: значения приводятся к норме, окно с отключённого монитора возвращается', async () => {
  const outOfRange = dir();
  writeConfig(outOfRange, { welcomeVersion: WELCOME_VERSION, opacity: 999, bounds: { x: 99999, y: 99999, width: 500, height: 400 } });
  const a = await start(outOfRange);
  await settled(a.app);
  const w = await mainWindow(a.app);
  expect(w.opacity).toBeCloseTo(1, 2);
  expect(w.bounds.x + w.bounds.width).toBeLessThanOrEqual(w.workArea.x + w.workArea.width);
  expect(w.bounds.y).toBeGreaterThanOrEqual(w.workArea.y);
  expect([w.bounds.width, w.bounds.height]).toEqual([500, 400]);
  await a.app.close();

  const wrongType = dir();
  writeConfig(wrongType, { opacity: 'много' });
  const b = await start(wrongType);
  await settled(b.app);
  expect((await mainWindow(b.app)).opacity).toBeCloseTo(1, 2);
});

test('кнопка «закрыть» скрывает окно и напоминает про хоткей; приложение продолжает работать', async () => {
  const { app, page } = await start(dir());
  await settled(app);
  await page.locator('[data-testid=close]').click();
  await expect(page.locator('[data-testid=status]')).toContainText(/Shift\+H/);
  await expect.poll(() => seam(app, (s) => s.isVisible())).toBe(false);
  await seam(app, (s) => s.toggle());
  expect(await seam(app, (s) => s.isVisible())).toBe(true);
});

test('меню значка: показать/скрыть, сквозные клики, проверить, выход', async () => {
  const { app, page } = await start(dir());
  await settled(app);
  const labels = (await seam(app, (s) => s.trayItems())).map((i) => i.label);
  expect(labels).toEqual([strings.tray.hide, strings.tray.clickThrough, strings.tray.check, strings.tray.quit]);

  await app.evaluate((_e, label) => (globalThis as never as { __lpTest: { trayClick(l: string): void } }).__lpTest.trayClick(label), strings.tray.hide);
  expect(await seam(app, (s) => s.isVisible())).toBe(false);
  expect((await seam(app, (s) => s.trayItems()))[0]?.label).toBe(strings.tray.show);
  await seam(app, (s) => s.toggle());

  await app.evaluate((_e, label) => (globalThis as never as { __lpTest: { trayClick(l: string): void } }).__lpTest.trayClick(label), strings.tray.clickThrough);
  await expect(page.locator('[data-testid=overlay]')).toHaveClass(/overlay-click-through/);
  expect((await seam(app, (s) => s.trayItems()))[1]?.checked).toBe(true);

  const closed = app.waitForEvent('close');
  await app.evaluate((_e, label) => (globalThis as never as { __lpTest: { trayClick(l: string): void } }).__lpTest.trayClick(label), strings.tray.quit);
  await closed;
});

test('занятый хоткей: настоящий отказ globalShortcut даёт предупреждение с названием комбинации', async () => {
  const { app, page } = await start(dir());
  await settled(app);
  const warnings = page.locator('[data-testid=hotkey-warning]');
  await expect(warnings).toHaveCount(0);
  await seam(app, (s) => s.registerHotkeysAgain());
  await expect(warnings).toHaveCount(Object.keys(HOTKEYS).length);
  await expect(warnings.first()).toContainText(/(Cmd|Ctrl)\+Shift\+H/);
  await expect(warnings.first()).toContainText('занята');
  await expect(warnings.nth(1)).toContainText(/(Cmd|Ctrl)\+Shift\+T/);
});
