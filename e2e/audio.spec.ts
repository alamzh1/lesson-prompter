import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type ElectronApplication } from '@playwright/test';
import { appType, cgWindows, freshDataDir, launch, removeDataDir, ROOT, seam, settled, type Launched } from './helpers';

// Настоящий микрофон здесь не открывается: Chromium берёт звук из файла, системного запроса разрешения нет.
const fixture = (name: string) => join(ROOT, 'e2e', 'fixtures', name);
// --no-sandbox только ради этого файла: песочница аудиосервиса Chromium не даёт ему прочитать образец и он отдаёт тишину.
// Тест окна захвата идёт без файла и с настоящей песочницей: подставное устройство там пищит само.
const fakeMic = (file: string | null) => ['--use-fake-device-for-media-stream', ...(file ? [`--use-file-for-fake-audio-capture=${fixture(file)}`, '--no-sandbox'] : [])];

async function withApp(file: string | null, run: (ctx: Launched & { data: string }) => Promise<void>): Promise<void> {
  const data = freshDataDir();
  const launched = await launch(data, { args: fakeMic(file) });
  try {
    await settled(launched.app);
    await seam(launched.app, (s) => s.setAudioPermissions({ microphone: 'granted', screen: 'granted' }));
    await run({ ...launched, data });
  } finally {
    await launched.app.close();
    removeDataDir(data);
  }
}

const count = (app: ElectronApplication, source: 'teacher' | 'student') =>
  app.evaluate((_e, src) => (globalThis as unknown as { __lpTest: { audioRecorded(s: string): { frames: number } } }).__lpTest.audioRecorded(src).frames, source);

async function waitFrames(app: ElectronApplication, source: 'teacher' | 'student', atLeast: number): Promise<void> {
  await expect.poll(() => count(app, source), { timeout: 20_000 }).toBeGreaterThanOrEqual(atLeast);
}

function decode(base64: string): Int16Array {
  const bytes = Buffer.from(base64, 'base64');
  return new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
}

test('список микрофонов и выбор в настройках; настройка сохраняется', async () => {
  await withApp('speech-ru-16k.wav', async ({ app, page }) => {
    const devices = await page.evaluate(() => window.api.audioDevices());
    expect(devices.length).toBeGreaterThan(0);
    expect(devices.every((d) => d.id && d.label)).toBe(true);
    const chosen = devices[0]!.id;
    const saved = await page.evaluate((id) => window.api.setSettings({ micId: id, systemAudio: false }), chosen);
    expect(saved).toMatchObject({ micId: chosen, systemAudio: false });
    await page.evaluate(() => window.api.openSettings());
    await expect.poll(() => seam(app, (s) => s.isSettingsOpen())).toBe(true);
    const settings = app.windows().find((w) => w.url().includes('settings'));
    expect(settings).toBeTruthy();
    await expect(settings!.locator(`[data-testid="mic-${chosen}"]`)).toBeChecked();
    await expect(settings!.locator('[data-testid=system-audio]')).not.toBeChecked();
  });
});

test('два источника разом: метки, 512 отсчётов, красная точка и уровень в интерфейсе', async () => {
  await withApp('speech-ru-16k.wav', async ({ app, page }) => {
    await seam(app, (s) => s.setSystemAudioFile('speech-en-16k.wav'));
    await page.locator('[data-testid=audio-toggle]').click();
    await expect(page.locator('[data-testid=audio-dot]')).toHaveAttribute('data-phase', 'listening', { timeout: 20_000 });
    await waitFrames(app, 'teacher', 20);
    await waitFrames(app, 'student', 20);
    const teacher = await seam(app, (s) => s.audioRecorded('teacher'));
    const student = await seam(app, (s) => s.audioRecorded('student'));
    expect(teacher.sizes).toEqual([512]);
    expect(student.sizes).toEqual([512]);
    await expect.poll(() => page.locator('[data-testid=audio-level-teacher]').getAttribute('data-level').then(Number)).toBeGreaterThan(0);
    await expect.poll(() => page.locator('[data-testid=audio-level-student]').getAttribute('data-level').then(Number)).toBeGreaterThan(0);
    // Интерфейс видит уровень, но не звук.
    expect(await page.evaluate(() => Object.keys(window.api).filter((k) => /pcm|frame/i.test(k)))).toEqual([]);

    await page.locator('[data-testid=audio-toggle]').click();
    await expect(page.locator('[data-testid=audio-dot]')).toHaveAttribute('data-phase', 'off');
    const after = await count(app, 'teacher');
    await page.waitForTimeout(400);
    expect(await count(app, 'teacher')).toBe(after);
  });
});

test('тишина с настоящим Silero: запись идёт, кадров нет', async () => {
  await withApp('silence-16k.wav', async ({ app, page }) => {
    const state = await page.evaluate(async () => {
      await window.api.audioToggle(true);
      return window.api.audioState();
    });
    expect(state.teacher.status).toBe('listening');
    await page.waitForTimeout(3000);
    expect(await count(app, 'teacher')).toBe(0);
  });
});

test('кадры настоящие 16 кГц моно: из файла 48 кГц 440 Гц остаются 440 Гц', async () => {
  await withApp('tone-440-48k.wav', async ({ app, page }) => {
    await seam(app, (s) => s.setAudioVad('pass'));
    await page.evaluate(() => window.api.audioToggle(true));
    await waitFrames(app, 'teacher', 100);
    const { base64, firstTs, lastTs, frames } = await seam(app, (s) => s.audioRecorded('teacher'));
    const pcm = decode(base64).subarray(512 * 20); // начало отбрасываем: запуск устройства
    let crossings = 0;
    for (let i = 1; i < pcm.length; i++) if (pcm[i - 1]! < 0 && pcm[i]! >= 0) crossings++;
    const seconds = pcm.length / 16000;
    expect(crossings / seconds).toBeGreaterThan(440 * 0.97);
    expect(crossings / seconds).toBeLessThan(440 * 1.03);
    const rate = ((frames - 1) * 512) / ((lastTs - firstTs) / 1000);
    expect(rate).toBeGreaterThan(16000 * 0.9);
    expect(rate).toBeLessThan(16000 * 1.1);
  });
});

test('выбранного микрофона нет: сообщение, приложение живо, другой источник работает', async () => {
  await withApp('speech-ru-16k.wav', async ({ app, page }) => {
    await seam(app, (s) => s.setSystemAudioFile('speech-en-16k.wav'));
    await page.evaluate(() => window.api.setSettings({ micId: 'пропавшее-устройство', systemAudio: true }));
    await page.locator('[data-testid=audio-toggle]').click();
    await expect(page.locator('[data-testid=audio-error-teacher]')).toContainText('Выбранный микрофон не найден', { timeout: 20_000 });
    await waitFrames(app, 'student', 5);
    expect(await seam(app, (s) => s.isVisible())).toBe(true);
  });
});

test('без разрешения на микрофон: подсказка, где включить; запроса нет, устройство не открывается', async () => {
  await withApp('speech-ru-16k.wav', async ({ app, page }) => {
    await seam(app, (s) => s.setAudioPermissions({ microphone: 'denied', screen: 'granted' }));
    await seam(app, (s) => s.setSystemAudioFile('speech-en-16k.wav'));
    await page.locator('[data-testid=audio-toggle]').click();
    await expect(page.locator('[data-testid=audio-error-teacher]')).toContainText('Конфиденциальность и безопасность', { timeout: 20_000 });
    await expect(page.locator('[data-testid=audio-error-teacher]')).toContainText('Микрофон');
    await waitFrames(app, 'student', 5);
    expect(await count(app, 'teacher')).toBe(0);
    expect(await seam(app, (s) => s.audioAskCount())).toBe(0);
  });
});

test('без «Записи экрана»: подсказка про неё и про выключение; микрофон работает; выключение убирает ошибку', async () => {
  await withApp('speech-ru-16k.wav', async ({ app, page }) => {
    await seam(app, (s) => s.setAudioPermissions({ microphone: 'granted', screen: 'not-determined' }));
    await page.locator('[data-testid=audio-toggle]').click();
    const error = page.locator('[data-testid=audio-error-student]');
    await expect(error).toContainText('Запись экрана', { timeout: 20_000 });
    await expect(error).toContainText('можно выключить');
    await waitFrames(app, 'teacher', 5);
    await page.locator('[data-testid=audio-toggle]').click();
    await page.evaluate(() => window.api.setSettings({ systemAudio: false }));
    await page.locator('[data-testid=audio-toggle]').click();
    await expect(page.locator('[data-testid=audio-dot]')).toHaveAttribute('data-phase', 'listening', { timeout: 20_000 });
    await expect(error).toHaveCount(0);
  });
});

test('окно захвата скрыто и защищено, защита основного не снята, в Dock и Alt+Tab ничего нового', async () => {
  await withApp(null, async ({ app, page }) => {
    await seam(app, (s) => s.setAudioVad('pass'));
    const pid = app.process().pid!;
    // Контрольный квадратик стартовой проверки WindowServer убирает с задержкой: считаем после него.
    await expect.poll(() => cgWindows(pid).filter((w) => w.onScreen).length).toBe(1);
    const before = 1;
    await page.evaluate(() => window.api.audioToggle(true));
    await waitFrames(app, 'teacher', 5);
    const windows = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().map((w) => ({ url: w.webContents.getURL(), visible: w.isVisible(), focusable: w.isFocusable(), protected: w.isContentProtected(), sandbox: (w.webContents as unknown as { getLastWebPreferences(): { sandbox: boolean; contextIsolation: boolean; nodeIntegration: boolean } }).getLastWebPreferences() })),
    );
    const capture = windows.find((w) => w.url.includes('capture.html'));
    const overlay = windows.find((w) => w.url.includes('index.html'));
    expect(capture).toMatchObject({ visible: false, focusable: false, protected: true, sandbox: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    expect(overlay).toMatchObject({ protected: true });
    expect(cgWindows(pid).filter((w) => w.onScreen).length).toBe(before);
    expect(appType(pid)).toContain('UIElement');

    // Страница захвата не получает API интерфейса и сети.
    const world = await app.evaluate(async ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('capture.html'))!;
      return win.webContents.executeJavaScript(`(async () => ({ api: typeof window.api, fetched: await fetch('https://example.com/').then(() => 'ok', () => 'blocked') }))()`);
    });
    expect(world).toEqual({ api: 'undefined', fetched: 'blocked' });
  });
});

function allFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    try {
      return statSync(path).isDirectory() ? allFiles(path) : [path];
    } catch {
      return [];
    }
  });
}

test('звук не пишется на диск: ни файла-записи, ни байтов кадра в папке данных', async () => {
  await withApp('speech-ru-16k.wav', async ({ app, page, data }) => {
    await page.evaluate(() => window.api.audioToggle(true));
    await waitFrames(app, 'teacher', 60);
    const { base64 } = await seam(app, (s) => s.audioRecorded('teacher'));
    await page.evaluate(() => window.api.audioToggle(false));
    await page.waitForTimeout(500);
    const pcm = Buffer.from(base64, 'base64');
    expect(pcm.length).toBeGreaterThan(512 * 2 * 60 - 1);
    // Ищем настоящие байты речи: кусок из одних нулей нашёлся бы в любом файле.
    const needles = Array.from({ length: 60 }, (_, frame) => pcm.subarray(frame * 1024, frame * 1024 + 256))
      .filter((n) => new Set(n).size > 32)
      .slice(0, 8);
    expect(needles.length).toBe(8);
    const files = allFiles(data);
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((f) => /\.(wav|pcm|raw|webm|ogg|aiff|m4a)$/i.test(f))).toEqual([]);
    for (const file of files) {
      let contents: Buffer;
      try {
        contents = readFileSync(file);
      } catch {
        continue;
      }
      for (const needle of needles) expect(contents.includes(needle), file).toBe(false);
    }
  });
});

/** Мощность частоты в сигнале (Гёрцель), нормированная на длину. */
function power(pcm: Int16Array, frequency: number): number {
  const k = 2 * Math.cos((2 * Math.PI * frequency) / 16000);
  let s1 = 0;
  let s2 = 0;
  for (const sample of pcm) {
    const s0 = sample + k * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  return (s1 * s1 + s2 * s2 - k * s1 * s2) / (pcm.length * pcm.length);
}

test('ScreenCaptureKit: настоящий системный звук приходит кадрами student (образец на -60 дБ, почти неслышно)', async () => {
  const data = freshDataDir();
  const { app, page } = await launch(data, { args: fakeMic('silence-16k.wav') });
  try {
    await settled(app);
    const screen = await app.evaluate(({ systemPreferences }) => systemPreferences.getMediaAccessStatus('screen'));
    test.skip(screen !== 'granted', 'нет разрешения «Запись экрана»: настоящий звук этим тестом не проверить');
    await seam(app, (s) => s.setAudioPermissions({ microphone: 'granted', screen: 'granted' }));
    await seam(app, (s) => s.setAudioVad('pass'));
    await page.evaluate(() => window.api.setSettings({ systemAudio: true }));
    await page.evaluate(() => window.api.audioToggle(true));
    expect((await page.evaluate(() => window.api.audioState())).student).toEqual({ status: 'listening' });
    await waitFrames(app, 'student', 40);
    const quietFrames = await count(app, 'student');

    // ffmpeg пишет синус на -18 дБ; -v 0.008 опускает его ещё на 42 дБ. Сам плеер — отдельный процесс.
    await new Promise<void>((resolve, reject) => {
      execFile('afplay', ['-v', '0.008', fixture('tone-440-48k.wav')], (error) => (error ? reject(error) : resolve()));
    });

    const { base64 } = await seam(app, (s) => s.audioRecorded('student'));
    const pcm = decode(base64);
    const before = pcm.subarray(0, quietFrames * 512);
    const during = pcm.subarray(quietFrames * 512 + 16000, pcm.length - 16000);
    console.log(`SCK: кадров ${pcm.length / 512}, 440 Гц до ${power(before, 440).toFixed(2)}, во время ${power(during, 440).toFixed(2)}`);
    expect(during.length).toBeGreaterThan(16000 * 2);
    expect(power(during, 440)).toBeGreaterThan(Math.max(1, power(before, 440) * 20));
  } finally {
    await page.evaluate(() => window.api.audioToggle(false)).catch(() => undefined);
    await app.close();
    removeDataDir(data);
  }
});
