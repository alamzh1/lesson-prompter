import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { appType, canPostKeys, cgWindows, freshDataDir, frontPid, launch, postKeys, removeDataDir, ROOT, settled } from './helpers';

const isMac = process.platform === 'darwin';
const electronBinary = createRequire(import.meta.url)('electron') as unknown as string;

interface Target {
  pid: number;
  value(): string;
  stop(): void;
}

/** Отдельное обычное приложение: на него фокус и должен вернуться. Настоящие нажатия идут только в него и в наше окно. */
async function startTarget(): Promise<Target> {
  const dataDir = mkdtempSync(join(tmpdir(), 'lp-e2e-target-'));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child: ChildProcess = spawn(electronBinary, [join(ROOT, 'e2e/fixtures/focus-target/main.cjs'), `--user-data-dir=${dataDir}`], { env, stdio: ['ignore', 'pipe', 'ignore'] });
  let value = '';
  const pid = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('тестовое приложение не запустилось')), 20_000);
    child.stdout?.setEncoding('utf8').on('data', (data: string) => {
      for (const line of data.split('\n')) {
        if (line.startsWith('READY:')) {
          clearTimeout(timer);
          resolve(Number(line.slice(6)));
        }
        if (line.startsWith('VALUE:')) value = line.slice(6);
      }
    });
  });
  return {
    pid,
    value: () => value,
    stop: () => {
      child.kill();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

const overlayState = (app: ElectronApplication) =>
  app.evaluate(({ BrowserWindow, app: a }) => {
    const w = BrowserWindow.getAllWindows()[0];
    return { focused: w?.isFocused(), visible: w?.isVisible(), contentProtected: w?.isContentProtected(), dock: a.dock?.isVisible(), pid: process.pid };
  });

const fieldValue = (page: Page) => page.locator('[data-testid=question]').inputValue();

test('настоящие нажатия: Cmd+Shift+K — ввод в поле панели, Esc — ввод снова у предыдущего приложения; Dock и Cmd+Tab чисты', async () => {
  test.skip(!isMac, 'настоящие нажатия посылаются средствами macOS');
  test.skip(!canPostKeys(), 'нет права «Универсальный доступ»: настоящие нажатия не дойдут');

  const target = await startTarget();
  const data = freshDataDir();
  const { app, page } = await launch(data);
  try {
    await settled(app);
    await expect.poll(frontPid, { timeout: 8000, message: 'впереди должно быть тестовое приложение' }).toBe(target.pid);
    expect((await overlayState(app)).focused).toBe(false);

    postKeys(target.pid, 'text:q');
    await expect.poll(target.value, { message: 'нажатие до хоткея идёт в предыдущее приложение' }).toBe('q');

    // Хоткей: панель берёт ввод, но активным приложением не становится.
    postKeys(target.pid, 'cmd+shift+k');
    await expect.poll(async () => (await overlayState(app)).focused, { timeout: 5000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('question');
    const pid = (await overlayState(app)).pid;
    const frontAfterHotkey = frontPid();
    console.log(`После Cmd+Shift+K: активное приложение ${frontAfterHotkey === target.pid ? 'прежнее' : frontAfterHotkey === pid ? 'наше' : 'чужое'}`);
    expect([target.pid, pid]).toContain(frontAfterHotkey);

    postKeys(frontAfterHotkey, 'text:abc');
    await expect.poll(() => fieldValue(page), { message: 'символы с клавиатуры в поле панели' }).toBe('abc');
    expect(target.value(), 'в предыдущее приложение они не попали').toBe('q');

    postKeys(frontAfterHotkey, 'esc');
    await expect.poll(async () => (await overlayState(app)).focused, { timeout: 5000 }).toBe(false);
    await expect.poll(frontPid, { timeout: 5000 }).toBe(target.pid);

    postKeys(target.pid, 'text:x');
    await expect.poll(target.value, { message: 'после Esc ввод снова у предыдущего приложения' }).toBe('qx');
    expect(await fieldValue(page)).toBe('abc');

    const after = await overlayState(app);
    expect(after.visible, 'окно осталось на экране').toBe(true);
    expect(after.contentProtected, 'защита на месте').toBe(true);
    expect(after.dock, 'нет в Dock').toBe(false);
    expect(appType(pid), 'нет в Cmd+Tab: тип приложения UIElement').toContain('UIElement');
    expect(cgWindows(pid).find((c) => c.width === 800 && c.height === 240)?.sharing, 'WindowServer: после возврата фокуса окно закрыто от захвата').toBe(0);

    // Из скрытого состояния тот же путь: окно показывается, ввод идёт в него, активное приложение не меняется.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.hide());
    postKeys(target.pid, 'cmd+shift+k');
    await expect.poll(async () => (await overlayState(app)).focused, { timeout: 5000 }).toBe(true);
    expect(frontPid(), 'показ скрытого окна не активирует приложение').toBe(target.pid);
    postKeys(target.pid, 'text:d');
    await expect.poll(() => fieldValue(page)).toBe('abcd');
    postKeys(target.pid, 'esc');
    await expect.poll(async () => (await overlayState(app)).focused, { timeout: 5000 }).toBe(false);

    // Окно настроек: ввод с клавиатуры работает. Esc снимает по одному слою: настройки → панель → предыдущее приложение.
    const [settingsPage] = await Promise.all([app.waitForEvent('window'), page.evaluate(() => void window.api.openSettings())]);
    await settingsPage.locator('[data-testid=settings]').waitFor();
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isFocused())), { timeout: 5000 }).toBe(true);
    expect(frontPid(), 'настройки не активируют приложение').toBe(target.pid);
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every((w) => w.isContentProtected()))).toBe(true);
    postKeys(target.pid, 'text:sk-1');
    await expect.poll(() => settingsPage.locator('[data-testid=api-key]').inputValue()).toBe('sk-1');
    postKeys(target.pid, 'esc');
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
    await expect.poll(async () => (await overlayState(app)).focused, { timeout: 5000 }).toBe(true);
    postKeys(target.pid, 'esc');
    await expect.poll(async () => (await overlayState(app)).focused, { timeout: 5000 }).toBe(false);
    await expect.poll(frontPid).toBe(target.pid);
    postKeys(target.pid, 'text:y');
    await expect.poll(target.value, { message: 'после закрытия настроек ввод снова у предыдущего приложения' }).toBe('qxy');
    expect(await fieldValue(page)).toBe('abcd');
  } finally {
    await app.close().catch(() => undefined);
    removeDataDir(data);
    target.stop();
  }
});
