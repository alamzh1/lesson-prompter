import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import type { CheckResult } from '../src/shared/ipc';
import type { TestSeam } from '../src/main/test-seam';
import { WELCOME_VERSION } from '../src/main/window-geometry';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Предупреждение первого запуска уже закрыто: оно перекрывает окно и проверяется своим тестом. */
export function freshDataDir(config: Record<string, unknown> = { welcomeVersion: WELCOME_VERSION }): string {
  const dir = mkdtempSync(join(tmpdir(), 'lp-e2e-'));
  writeConfig(dir, config);
  return dir;
}

export function removeDataDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export function writeConfig(dir: string, config: unknown): void {
  writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
}

export interface Launched {
  app: ElectronApplication;
  page: Page;
}

export async function launch(dataDir: string, options: { seam?: boolean; apiBase?: string; sttBase?: string; openaiBase?: string; authBase?: string; args?: string[] } = {}): Promise<Launched> {
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  // Редакторы и агенты на Electron оставляют эту переменную: с ней Electron стартует как голый Node.
  delete env.ELECTRON_RUN_AS_NODE;
  // Нагрузочный режим включает только e2e/load.spec.ts: обычному тесту нужны хоткеи и видимое окно.
  delete env.LP_LOAD;
  if (options.seam !== false) env.LP_E2E = '1';
  else delete env.LP_E2E;
  if (options.apiBase) env.LP_API_BASE = options.apiBase;
  else delete env.LP_API_BASE;
  if (options.sttBase) env.LP_STT_BASE = options.sttBase;
  else delete env.LP_STT_BASE;
  if (options.openaiBase) env.LP_OPENAI_BASE = options.openaiBase;
  else delete env.LP_OPENAI_BASE;
  // Подставной вход ChatGPT: без него тест не может дойти до настоящего auth.openai.com (браузер всё равно подменён швом).
  if (options.authBase) env.LP_OPENAI_AUTH_BASE = options.authBase;
  else delete env.LP_OPENAI_AUTH_BASE;
  // Подставной пароль Chromium: тесты не трогают настоящую связку ключей и не вызывают её окно.
  const app = await electron.launch({ args: [ROOT, `--user-data-dir=${dataDir}`, '--use-mock-keychain', ...(options.args ?? [])], env });
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  return { app, page };
}

/** Самопроверка теперь живёт в панели внутри окна. */
export async function openCheckPanel(page: Page): Promise<void> {
  await page.locator('[data-testid=indicator]').click();
  await page.locator('[data-testid=check-panel]').waitFor();
  await page.mouse.move(1, 1);
}

/** Вызов тестового шва в main. Функция сериализуется, замыкания недоступны. */
export function seam<T>(app: ElectronApplication, fn: (s: TestSeam) => T | Promise<T>): Promise<T> {
  return app.evaluate(
    async (_electron, source) => {
      const call = new Function('s', `return (${source})(s)`);
      return call((globalThis as unknown as { __lpTest: TestSeam }).__lpTest) as T;
    },
    fn.toString(),
  );
}

/** Ждём появления шва и конца стартовой проверки: она идёт при каждом запуске. */
export async function settled(app: ElectronApplication): Promise<CheckResult> {
  await app.evaluate(async () => {
    while (!(globalThis as { __lpTest?: unknown }).__lpTest) await new Promise((r) => setTimeout(r, 20));
  });
  return seam(app, (s) => s.startupCheck());
}

/** Имя активного приложения, как его видит сама система. Разрешений не требует. */
export function frontApp(): string {
  const asn = execFileSync('lsappinfo', ['front'], { encoding: 'utf8' }).trim();
  const info = execFileSync('lsappinfo', ['info', '-only', 'name', asn], { encoding: 'utf8' });
  return /"LSDisplayName"="(.*)"/.exec(info)?.[1] ?? info.trim();
}

/** pid активного приложения: у тестовых приложений одно имя «Electron», различить можно только так. */
export function frontPid(): number {
  const asn = execFileSync('lsappinfo', ['front'], { encoding: 'utf8' }).trim();
  const info = execFileSync('lsappinfo', ['info', '-only', 'pid', asn], { encoding: 'utf8' });
  return Number(/"?pid"?=(\d+)/.exec(info)?.[1] ?? -1);
}

export function appType(pid: number): string {
  const asn = execFileSync('lsappinfo', ['find', `pid=${pid}`], { encoding: 'utf8' }).trim();
  return execFileSync('lsappinfo', ['info', '-only', 'ApplicationType', asn], { encoding: 'utf8' }).trim();
}

export interface CgWindow {
  layer: number;
  sharing: number;
  width: number;
  height: number;
  onScreen: boolean;
}

/** Окна процесса глазами WindowServer, независимо от того, что о себе думает Electron. */
export function cgWindows(pid: number): CgWindow[] {
  const out = execFileSync('swift', [join(ROOT, 'e2e', 'cg-windows.swift'), String(pid)], { encoding: 'utf8' });
  return JSON.parse(out) as CgWindow[];
}

/** Есть ли у процесса право слать настоящие нажатия (Универсальный доступ). */
export function canPostKeys(): boolean {
  return execFileSync('swift', [join(ROOT, 'e2e', 'post-keys.swift'), 'trusted'], { encoding: 'utf8' }).trim() === 'true';
}

/**
 * Настоящие нажатия через систему, а не через Chromium. Шлёт только когда впереди ожидаемое приложение:
 * нажатие не должно уйти в чужую программу. Команды: `cmd+shift+k`, `esc`, `text:abc`.
 */
export function postKeys(expectedFrontPid: number, ...commands: string[]): void {
  const front = frontPid();
  if (front !== expectedFrontPid) throw new Error(`Впереди чужое приложение (pid ${front}), нажатия не отправлены`);
  execFileSync('swift', [join(ROOT, 'e2e', 'post-keys.swift'), ...commands], { encoding: 'utf8' });
}
