import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type ElectronApplication } from '@playwright/test';
import { freshDataDir, launch, openCheckPanel, removeDataDir, seam, settled } from './helpers';
import type { SyntheticFrame, TestSeam } from '../src/main/test-seam';
import { CHECK_CONTROL_COLOR, CHECK_FILL_COLOR } from '../src/shared/check-colors';

let data: string;
let app: ElectronApplication;
let page: Awaited<ReturnType<typeof launch>>['page'];

test.beforeEach(async () => {
  data = freshDataDir();
  ({ app, page } = await launch(data));
  await settled(app);
  await openCheckPanel(page);
});

test.afterEach(async () => {
  await app.close().catch(() => undefined);
  removeDataDir(data);
});

const indicator = () => page.locator('[data-testid=indicator]');
const opacity = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getOpacity());

function synthetic(kind: SyntheticFrame) {
  return app.evaluate(
    (_e, k) => (globalThis as never as { __lpTest: { runSyntheticCheck(x: string): Promise<{ result: { status: string; reason: string; capturedShare?: number; framePreview?: string; caveatSck: boolean }; atCapture: { fill: boolean; controlOpen: boolean } }> } }).__lpTest.runSyntheticCheck(k),
    kind,
  );
}

async function expectRestored() {
  expect(await seam(app, (s) => s.isControlWindowOpen())).toBe(false);
  await expect(page.locator('[data-testid=check-fill]')).toHaveCount(0);
  expect((await page.evaluate(() => window.api.getWindowState())).checkFill).toBe(false);
}

test('по умолчанию в тестах кадр подставной: настоящий экран не снимается, вердикт честный — «не удалось проверить»', async () => {
  const startup = await seam(app, (s) => s.startupCheck());
  expect(startup).toMatchObject({ status: 'unverified', reason: 'control-missing' });
  await expect(indicator()).toHaveAttribute('data-status', 'unverified');
  await expect(page.locator('[data-testid=reason]')).toContainText('ничего не доказала');
  await expect(page.locator('[data-testid=instruction]')).toContainText('начните демонстрацию');
  await expectRestored();
});

test('самопроверка на этой машине выдаёт честный вердикт по настоящему захвату', async () => {
  await seam(app, (s) => s.setRealCapture(true));
  const startup = await seam(app, (s) => s.startupCheck());
  const permission = await app.evaluate(({ systemPreferences }) => systemPreferences.getMediaAccessStatus('screen'));
  const result = await seam(app, (s) => s.runCheck());
  const summary = `Самопроверка: разрешение=${permission}, при запуске=${startup.status}/${startup.reason}, по кнопке=${result.status}/${result.reason}, доля=${result.capturedShare ?? '—'}, кадр=${result.framePreview ? 'есть' : 'нет'}, оговорка SCK=${result.caveatSck}`;
  console.log(summary);
  test.info().annotations.push({ type: 'verdict', description: summary });
  if (permission !== 'granted') {
    expect(result).toMatchObject({ status: 'unverified', reason: 'no-permission' });
  } else {
    // Окно защищено от захвата: «видно в захвате» здесь означало бы, что защита не работает. Жёлтый допустим только с названной причиной.
    expect(result.status, summary).not.toBe('visible');
    if (result.status === 'unverified') expect(['control-missing', 'capture-failed']).toContain(result.reason);
    else expect(result).toMatchObject({ status: 'protected', reason: 'ok' });
    expect(result.framePreview).toMatch(/^data:image\/jpeg;base64,/);
  }
  await expect(indicator()).toHaveAttribute('data-status', result.status);
  await expectRestored();
});

test('настоящий захват мимо проверки разрешения: зелёного не бывает без контрольного окна, всё снято', async () => {
  const result = await seam(app, (s) => s.runCheckIgnoringPermission());
  const permission = await app.evaluate(({ systemPreferences }) => systemPreferences.getMediaAccessStatus('screen'));
  console.log(`Настоящий захват, разрешение=${permission}: ${result.status}/${result.reason}`);
  if (permission !== 'granted') expect(result.status).toBe('unverified');
  await expectRestored();
});

test('детектор на настоящем кадре: если снять защиту, тот же захват обязан поймать окно', async () => {
  await seam(app, (s) => s.setRealCapture(true));
  const permission = await app.evaluate(({ systemPreferences }) => systemPreferences.getMediaAccessStatus('screen'));
  test.skip(permission !== 'granted', 'нужно разрешение «Запись экрана»');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentProtection(false));
  try {
    await new Promise((r) => setTimeout(r, 300));
    const result = await seam(app, (s) => s.runCheck());
    console.log(`Контроль детектора, защита снята: ${result.status}/${result.reason}, доля=${result.capturedShare}`);
    expect(result).toMatchObject({ status: 'visible', reason: 'captured' });
    expect(result.capturedShare).toBeGreaterThan(0.9);
  } finally {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentProtection(true));
  }
  await new Promise((r) => setTimeout(r, 300));
  const again = await seam(app, (s) => s.runCheck());
  console.log(`Защита возвращена: ${again.status}/${again.reason}, доля=${again.capturedShare}`);
  expect(again).toMatchObject({ status: 'protected', reason: 'ok' });
  await expectRestored();
});

test('чёрный кадр при настоящих окнах → жёлтый; заливка и контрольное окно были на экране и сняты', async () => {
  await page.evaluate(() => window.api.setOpacity(50));
  const { result, atCapture } = await synthetic('black');
  expect(result).toMatchObject({ status: 'unverified', reason: 'control-missing' });
  expect(atCapture).toMatchObject({ fill: true, controlOpen: true });
  await expect(indicator()).toHaveAttribute('data-status', 'unverified');
  await expectRestored();
  expect(await opacity()).toBeCloseTo(0.5, 2);
});

test('окно в кадре → красный; пойманный кадр и рамка показаны', async () => {
  const { result } = await synthetic('caught');
  expect(result).toMatchObject({ status: 'visible', reason: 'captured' });
  expect(result.capturedShare).toBeGreaterThan(0.9);
  await expect(indicator()).toHaveAttribute('data-status', 'visible');
  await expect(page.locator('[data-testid=frame] img')).toHaveAttribute('src', /^data:image\/jpeg;base64,/);
  const rect = page.locator('[data-testid=frame-rect]');
  await expect(rect).toBeVisible();
  expect(await rect.evaluate((el) => (el as HTMLElement).style.width)).not.toBe('');
  await expectRestored();
});

test('окна нет, контрольное есть → зелёный с оговоркой про ScreenCaptureKit на macOS 15+', async () => {
  const { result } = await synthetic('clean');
  expect(result).toMatchObject({ status: 'protected', reason: 'ok' });
  await expect(indicator()).toHaveAttribute('data-status', 'protected');
  await expect(page.locator('[data-testid=reason]')).toContainText('не гарантия');
  const darwinMajor = process.platform === 'darwin' ? Number((await import('node:os')).release().split('.')[0]) : 0;
  // Оговорка есть ровно там, где её обещает вердикт, и нигде больше.
  expect(result.caveatSck).toBe(darwinMajor >= 24);
  if (darwinMajor >= 24) await expect(page.locator('[data-testid=caveat]')).toContainText('ScreenCaptureKit');
  else await expect(page.locator('[data-testid=caveat]')).toHaveCount(0);
});

test('сбой захвата: окно возвращено, непрозрачность прежняя, вердикт жёлтый', async () => {
  await page.evaluate(() => window.api.setOpacity(40));
  const { result, atCapture } = await synthetic('throw');
  expect(result).toMatchObject({ status: 'unverified', reason: 'capture-failed' });
  expect(atCapture).toMatchObject({ fill: true, controlOpen: true });
  await expectRestored();
  expect(await opacity()).toBeCloseTo(0.4, 2);
  await expect(page.locator('[data-testid=opacity-value]')).toHaveText('40 %');
});

test('скрытое окно проверяется и возвращается скрытым', async () => {
  await seam(app, (s) => s.toggle());
  expect(await seam(app, (s) => s.isVisible())).toBe(false);
  const { result, atCapture } = await synthetic('clean');
  expect(result.status).toBe('protected');
  expect(atCapture.fill).toBe(true);
  expect(await seam(app, (s) => s.isVisible())).toBe(false);
  await expectRestored();
});

test('контрольное окно и заливка действительно закрашены контрольными цветами', async () => {
  // Без этого на машине с разрешением зелёный или жёлтый был бы случайным.
  const pixels = await app.evaluate(async ({ BrowserWindow }) => {
    const seamApi = (globalThis as never as { __lpTest: { runSyntheticCheck(k: string): Promise<unknown> } }).__lpTest;
    const main = BrowserWindow.getAllWindows()[0];
    const rgbOf = async (w: Electron.BrowserWindow) => {
      const image = await w.webContents.capturePage();
      const { width, height } = image.getSize();
      const b = image.toBitmap();
      const i = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
      return [b[i + 2], b[i + 1], b[i]];
    };
    const found: { fill?: unknown; control?: unknown } = {};
    const pending = seamApi.runSyntheticCheck('clean');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !found.control) {
      const control = BrowserWindow.getAllWindows().find((w) => w !== main && w.isVisible());
      if (control && main) {
        found.fill = await rgbOf(main);
        found.control = await rgbOf(control);
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    await pending;
    return found;
  });
  const near = (actual: unknown, c: { r: number; g: number; b: number }) => {
    const [r, g, b] = actual as number[];
    return Math.abs((r ?? 0) - c.r) <= 40 && Math.abs((g ?? 0) - c.g) <= 40 && Math.abs((b ?? 0) - c.b) <= 40;
  };
  expect(near(pixels.fill, CHECK_FILL_COLOR), `заливка ${String(pixels.fill)}`).toBe(true);
  expect(near(pixels.control, CHECK_CONTROL_COLOR), `контрольное ${String(pixels.control)}`).toBe(true);
});

test('параллельный вызов не запускает вторую проверку; кадры не попадают на диск', async () => {
  const before = await seam(app, (s) => s.stubCaptureCount());
  const [a, b] = await page.evaluate(() => Promise.all([window.api.runCheck(), window.api.runCheck()]));
  expect(a).toEqual(b);
  // Равные ответы не доказывают, что проверка одна: кадр запрошен ровно один раз.
  expect((await seam(app, (s) => s.stubCaptureCount())) - before).toBe(1);
  await synthetic('caught');
  const images = (readdirSync(data, { recursive: true }) as string[]).filter((f) => /\.(jpe?g|png|bmp|webp)$/i.test(join(f)));
  expect(images).toEqual([]);
});

test.describe('окно скрыли или сдвинули во время проверки', () => {
  test('скрытие хоткеем, пока идёт ожидание перед захватом → жёлтый, а не зелёный; окно остаётся скрытым', async () => {
    const result = await app.evaluate(async ({ BrowserWindow }) => {
      const s = (globalThis as never as { __lpTest: TestSeam }).__lpTest;
      const main = BrowserWindow.getAllWindows()[0];
      const pending = s.runSyntheticCheck('clean');
      // Контрольное окно показано: идёт ожидание перед захватом, координаты уже прочитаны.
      while (!BrowserWindow.getAllWindows().some((w) => w !== main && w.isVisible())) await new Promise((r) => setTimeout(r, 5));
      s.toggle();
      return (await pending).result;
    });
    expect(result).toMatchObject({ status: 'unverified', reason: 'capture-failed' });
    await expect(indicator()).toHaveAttribute('data-status', 'unverified');
    expect(await seam(app, (s) => s.isVisible())).toBe(false);
    await expectRestored();
  });

  test('сдвиг окна, пока идёт ожидание перед захватом → жёлтый, а не зелёный', async () => {
    const result = await app.evaluate(async ({ BrowserWindow }) => {
      const s = (globalThis as never as { __lpTest: TestSeam }).__lpTest;
      const main = BrowserWindow.getAllWindows()[0];
      const pending = s.runSyntheticCheck('clean');
      while (!BrowserWindow.getAllWindows().some((w) => w !== main && w.isVisible())) await new Promise((r) => setTimeout(r, 5));
      const [x = 0, y = 0] = main?.getPosition() ?? [];
      main?.setPosition(x - 200, y);
      return (await pending).result;
    });
    expect(result).toMatchObject({ status: 'unverified', reason: 'capture-failed' });
    await expectRestored();
  });
});

test.describe('зависшие шаги настоящих окон', () => {
  test.setTimeout(45_000);

  test('capturePage завис → жёлтый в пределах общего лимита, заливка снята, непрозрачность прежняя', async () => {
    await page.evaluate(() => window.api.setOpacity(40));
    const { result } = await app.evaluate(async ({ BrowserWindow }) => {
      const contents = BrowserWindow.getAllWindows()[0]?.webContents as unknown as Record<string, unknown>;
      contents.capturePage = () => new Promise(() => undefined);
      try {
        const s = (globalThis as never as { __lpTest: TestSeam }).__lpTest;
        return await s.runSyntheticCheck('clean');
      } finally {
        delete contents.capturePage;
      }
    });
    expect(result).toMatchObject({ status: 'unverified', reason: 'capture-failed' });
    await expect(indicator()).toHaveAttribute('data-status', 'unverified');
    await expectRestored();
    expect(await opacity()).toBeCloseTo(0.4, 2);
    expect((await synthetic('clean')).result.status).toBe('protected');
  });

  test('загрузка контрольного окна зависла → жёлтый, контрольное окно закрыто, заливка снята', async () => {
    const { result } = await app.evaluate(async ({ BrowserWindow }) => {
      const proto = BrowserWindow.prototype as unknown as { loadURL: unknown };
      const original = proto.loadURL;
      proto.loadURL = () => new Promise(() => undefined);
      try {
        const s = (globalThis as never as { __lpTest: TestSeam }).__lpTest;
        return await s.runSyntheticCheck('clean');
      } finally {
        proto.loadURL = original;
      }
    });
    expect(result).toMatchObject({ status: 'unverified', reason: 'capture-failed' });
    await expectRestored();
    expect((await synthetic('clean')).result.status).toBe('protected');
  });
});
