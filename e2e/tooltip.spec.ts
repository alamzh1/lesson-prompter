import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { reasonText, strings } from '../src/renderer/strings';
import { IpcChannel } from '../src/shared/ipc';
import { cgWindows, freshDataDir, launch, openCheckPanel, removeDataDir, settled } from './helpers';

const isMac = process.platform === 'darwin';

let data: string;
let app: ElectronApplication;
let page: Page;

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

const tooltip = () => page.locator('[data-testid=tooltip]');
const away = () => page.mouse.move(1, 1);
const minimalWindow = async () => {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ width: 320, height: 240 }));
  await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual([320, 240]);
};

/** Подсказка целиком внутри окна, и текст не срезан ни рамкой, ни переполнением. */
async function expectFullyInside(text: string) {
  await expect(tooltip()).toHaveText(text);
  const box = await tooltip().evaluate((el) => {
    const r = el.getBoundingClientRect();
    return {
      left: r.left, top: r.top, right: r.right, bottom: r.bottom,
      viewportW: innerWidth, viewportH: innerHeight,
      overflowX: el.scrollWidth - el.clientWidth, overflowY: el.scrollHeight - el.clientHeight,
    };
  });
  expect(box.left, 'левый край').toBeGreaterThanOrEqual(0);
  expect(box.top, 'верхний край').toBeGreaterThanOrEqual(0);
  expect(box.right, 'правый край').toBeLessThanOrEqual(box.viewportW);
  expect(box.bottom, 'нижний край').toBeLessThanOrEqual(box.viewportH);
  expect(box.overflowX, 'срез по ширине').toBeLessThanOrEqual(0);
  expect(box.overflowY, 'срез по высоте').toBeLessThanOrEqual(0);
}

const anchors = [
  { name: 'индикатор', testid: 'indicator', text: () => reasonText('ok', isMac) },
  { name: 'прозрачность', testid: 'opacity-control', text: () => strings.opacity },
  { name: 'крестик', testid: 'close', text: () => strings.buttons.close },
  { name: 'кнопка проверки', testid: 'check-button', text: () => strings.checkTooltip },
] as const;

const showVerdict = (reason: string) =>
  app.evaluate(({ BrowserWindow }, arg) => {
    BrowserWindow.getAllWindows()[0]?.webContents.send(arg.channel, { status: 'unverified', reason: arg.reason, caveatSck: false });
  }, { channel: IpcChannel.checkResult, reason });

test('системных подсказок нет: ни одного атрибута title ни до проверки, ни после', async () => {
  expect(await page.locator('[title]').count()).toBe(0);
  await showVerdict('no-permission');
  await expect(page.locator('[data-testid=indicator]')).toHaveAttribute('data-status', 'unverified');
  expect(await page.locator('[title]').count()).toBe(0);
});

for (const anchor of anchors) {
  test(`${anchor.name}: наведение открывает подсказку, уход закрывает; при 320×240 текст целиком в окне`, async () => {
    await showVerdict('ok');
    await minimalWindow();
    await expect(tooltip()).toHaveCount(0);
    await page.locator(`[data-testid=${anchor.testid}]`).hover();
    await expect(tooltip()).toBeVisible();
    await expectFullyInside(anchor.text());
    await away();
    await expect(tooltip()).toHaveCount(0);
  });
}

test('самая длинная причина при 320×240 помещается целиком', async () => {
  // Самая длинная ищется по всем причинам, а не назначается: добавят длиннее — тест проверит её.
  const reasons = ['ok', 'captured', 'no-permission', 'control-missing', 'capture-failed', 'os-too-old'] as const;
  const longest = reasons.reduce((best, r) => (reasonText(r, isMac).length > reasonText(best, isMac).length ? r : best));
  await minimalWindow();
  await showVerdict(longest);
  await page.locator('[data-testid=indicator]').hover();
  await expectFullyInside(reasonText(longest, isMac));
});

test('подсказка открыта у нижней кнопки в прокрученном окне 320×240: не вылезает вниз', async () => {
  await minimalWindow();
  const button = page.locator('[data-testid=check-button]');
  await button.evaluate((el) => el.scrollIntoView({ block: 'end' }));
  await button.hover();
  await expectFullyInside(strings.checkTooltip);
});

test('подсказка открывается и с клавиатуры, при уходе фокуса закрывается', async () => {
  // Панель открыта мышью: фокус на её кнопке «Закрыть», следующий Tab — на кнопку проверки.
  await page.keyboard.press('Tab');
  await expect(page.locator('[data-testid=check-button]')).toBeFocused();
  await expect(tooltip()).toHaveText(strings.checkTooltip);
  await page.locator('[data-testid=check-button]').blur();
  await expect(tooltip()).toHaveCount(0);
});

test('клик по кнопке проверки убирает подсказку: она не залипает, пока кнопка выключена', async () => {
  const button = page.locator('[data-testid=check-button]');
  await button.hover();
  await expect(tooltip()).toBeVisible();
  await button.click();
  await expect(tooltip()).toHaveCount(0);
});

test('подсказка рисуется внутри окна: новых окон у процесса не появляется, настоящая заливка проверки её перекрывает', async () => {
  const pid = await app.evaluate(() => process.pid);
  const before = isMac ? cgWindows(pid).length : 0;
  await page.locator('[data-testid=indicator]').hover();
  await expect(tooltip()).toBeVisible();
  if (isMac) expect(cgWindows(pid).length, 'окна процесса').toBe(before);
  const box = await tooltip().boundingBox();
  expect(box).not.toBeNull();
  // Заливка приходит так же, как при настоящей проверке: состоянием окна. Подставных элементов в странице нет.
  await app.evaluate(({ BrowserWindow }, channel) => {
    BrowserWindow.getAllWindows()[0]?.webContents.send(channel, { opacity: 100, clickThrough: false, hotkeyFailures: [], checkFill: true });
  }, IpcChannel.windowState);
  await expect(page.locator('[data-testid=check-fill]')).toBeVisible();
  // Точка в центре того места, где была подсказка: поверх неё не должно оказаться ничего, кроме заливки.
  const coveredBy = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.getAttribute('data-testid') ?? null, { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 });
  // Если подсказка закрылась сама под заливкой, под её прежним местом всё равно заливка: на экране ничего поверх неё.
  expect(coveredBy, 'что сверху на месте подсказки').toBe('check-fill');
});
