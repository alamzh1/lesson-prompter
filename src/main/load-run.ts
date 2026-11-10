import { execFile } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { url as inspectorUrl } from 'node:inspector';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { FRAME_SAMPLES, SAMPLE_RATE, type AudioSource } from '../shared/audio';
import type { SttEvent, SttState } from '../shared/stt';
import type { SettingsService } from './settings';
import type { TestSeam } from './test-seam';

// Прогон памяти изнутри main: без инспектора Playwright, который сам искажает кучу. Только подставные источники звука и сервер на 127.0.0.1.
// Ничего не копит в памяти: всё уходит в журнал, разбирает его e2e/load.spec.ts.

const FRAME_SEC = FRAME_SAMPLES / SAMPLE_RATE;
const FAKE_KEY = 'dg-load-fake-key-0000';
const SYSTEM_SAMPLE = 'speech-en-16k.wav';
const SYSTEM_INTERVAL_MS = 32;
const IDLE_SAMPLES = 2;
const LISTEN_TIMEOUT_MS = 20_000;
// Footprint процесса GPU изредка подскакивает на ~40 МБ и через минуту возвращается: один снимок на краю прогона мог бы и спрятать рост, и выдумать его.
const EDGE_SAMPLES = 5;
const EDGE_SAMPLE_MS = 15_000;
const AFTER_STOP_MS = 10_000;
// Пробует кадры одну секунду на снимок: постоянный цикл requestAnimationFrame сам заставил бы окно рисоваться и исказил замер.
const RAF_PROBE = `new Promise((resolve) => {
  let frames = 0;
  const finish = () => resolve(frames);
  const started = performance.now();
  const tick = () => {
    frames++;
    if (performance.now() - started < 1000) requestAnimationFrame(tick);
    else finish();
  };
  requestAnimationFrame(tick);
  setTimeout(finish, 1500);
})`;

interface ProcessMetric {
  pid: number;
  type: string;
  memory: { workingSetSize: number };
  cpu: { percentCPUUsage: number };
}

interface WindowLike {
  webContents: { getURL(): string; getOSProcessId(): number; executeJavaScript(code: string): Promise<unknown> };
}

export interface LoadRunDeps {
  seam: TestSeam;
  stt: { state(): SttState; onFinal(cb: (event: SttEvent) => void): () => void; keysChanged(): void; ringSeconds(source: AudioSource): number };
  settings: SettingsService;
  sttKey(key: string): unknown;
  listen(on: boolean): Promise<unknown>;
  /** Идёт ли процесс локального движка: модель должна жить только при прослушивании. */
  engineRunning(): boolean;
  audioPhase(): string;
  windows(): WindowLike[];
  metrics(): ProcessMetric[];
  hotkeyTaken(accelerator: string): boolean;
  hotkeyNames(): string[];
  env: Record<string, string | undefined>;
  quit(): void;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const mb = (bytes: number) => Math.round((bytes / 2 ** 20) * 100) / 100;

/** Footprint macOS: занятая процессом память, без общих библиотек. На других системах утилиты нет. */
function footprintMb(pid: number): Promise<number | null> {
  return new Promise((resolve) => {
    execFile('footprint', ['-p', String(pid)], { encoding: 'utf8' }, (error, out) => {
      const match = error ? null : /Footprint: ([\d.]+) (KB|MB|GB)/.exec(out);
      if (!match) return resolve(null);
      const value = Number(match[1]);
      resolve(match[2] === 'KB' ? value / 1024 : match[2] === 'GB' ? value * 1024 : value);
    });
  });
}

export async function runLoad(deps: LoadRunDeps): Promise<void> {
  const { seam, stt, settings, env } = deps;
  const journalPath = env.LP_LOAD_JOURNAL;
  if (!journalPath) throw new Error('LP_LOAD_JOURNAL не задан');
  const idleSeconds = Number(env.LP_LOAD_IDLE_SECONDS ?? 30);
  const warmupMinutes = Number(env.LP_LOAD_WARMUP_MINUTES ?? 3);
  const soakMinutes = Number(env.LP_LOAD_SOAK_MINUTES ?? 90);
  // По умолчанию тестовый сервер, как раньше. LP_LOAD_STT=gigaam — настоящая модель, положенная в папку данных тестом.
  const provider = env.LP_LOAD_STT === 'gigaam' ? 'gigaam' : 'deepgram';

  const journal = (entry: Record<string, unknown>) => appendFileSync(journalPath, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);

  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;

  const findWindow = (pattern: RegExp) => deps.windows().find((w) => pattern.test(w.webContents.getURL()));
  const overlay = () => findWindow(/index\.html$/);
  const capture = () => findWindow(/capture\.html$/);

  const replicas: Record<AudioSource, number> = { teacher: 0, student: 0 };
  deps.stt.onFinal((event) => replicas[event.speaker]++);

  const collectGarbage = async (): Promise<Record<string, boolean>> => {
    gc();
    const inWindow = async (win: WindowLike | undefined) => (await win?.webContents.executeJavaScript('typeof window.gc === "function" ? (window.gc(), true) : false').catch(() => false)) === true;
    const result = { main: true, overlay: await inWindow(overlay()), capture: await inWindow(capture()) };
    await sleep(3000);
    return result;
  };

  let overlayRafFrames = 0;
  const sample = async (phase: string, minute: number | null, extra: Record<string, unknown> = {}): Promise<void> => {
    overlayRafFrames += Number(await overlay()?.webContents.executeJavaScript(RAF_PROBE).catch(() => 0)) || 0;
    const list = deps.metrics();
    const memory = process.memoryUsage();
    const overlayWin = overlay();
    const overlayPid = overlayWin?.webContents.getOSProcessId() ?? -1;
    const capturePid = capture()?.webContents.getOSProcessId() ?? -1;
    const processes: { pid: number; type: string; workingSetMb: number; footprintMb: number | null }[] = [];
    for (const p of list) {
      const type = p.pid === overlayPid ? 'overlay' : p.pid === capturePid ? 'capture' : p.type === 'Browser' ? 'main' : p.type;
      processes.push({ pid: p.pid, type, workingSetMb: mb(p.memory.workingSetSize * 1024), footprintMb: await footprintMb(p.pid) });
    }
    const state = stt.state();
    journal({
      kind: 'sample',
      phase,
      minute,
      cpu: Math.round(list.reduce((sum, p) => sum + p.cpu.percentCPUUsage, 0) * 100) / 100,
      main: { rss: mb(memory.rss), heapUsed: mb(memory.heapUsed), heapTotal: mb(memory.heapTotal), external: mb(memory.external), arrayBuffers: mb(memory.arrayBuffers) },
      processes,
      overlayRafFrames,
      overlayVisibility: await overlayWin?.webContents.executeJavaScript('document.visibilityState').catch(() => 'unknown'),
      stt: { teacher: state.teacher, student: state.student, ringSec: { teacher: stt.ringSeconds('teacher'), student: stt.ringSeconds('student') } },
      replicas: { ...replicas },
      frames: { teacher: seam.audioFrameCount('teacher'), student: seam.audioFrameCount('student') },
      transcriptLines: seam.transcript().length,
      settingsReads: seam.settingsReadCount(),
      audioPhase: deps.audioPhase(),
      engineRunning: deps.engineRunning(),
      ...extra,
    });
  };

  journal({
    kind: 'start',
    pid: process.pid,
    inspector: inspectorUrl() ?? null,
    hotkeysTaken: deps.hotkeyNames().filter((accelerator) => deps.hotkeyTaken(accelerator)),
    hotkeysKnown: deps.hotkeyNames().length,
    config: { idleSeconds, warmupMinutes, soakMinutes, systemIntervalMs: SYSTEM_INTERVAL_MS, systemSample: SYSTEM_SAMPLE, provider },
  });

  seam.setAudioPermissions({ microphone: 'granted', screen: 'granted' });
  seam.setAudioVad('real');
  seam.setAudioRecording(false);
  seam.setSystemAudioFile(SYSTEM_SAMPLE, SYSTEM_INTERVAL_MS);
  settings.update({ systemAudio: true, sttProvider: provider });
  if (provider === 'deepgram') deps.sttKey(FAKE_KEY);
  stt.keysChanged();

  // 1. Простой: окно есть, записи нет.
  deps.metrics(); // первое чтение процессора считается с запуска
  for (let i = 1; i <= IDLE_SAMPLES; i++) {
    await sleep((idleSeconds * 1000) / IDLE_SAMPLES);
    await sample('idle', null);
  }

  // 2. Запись и прогрев: что нарастает в первые минуты, ростом не считается.
  await deps.listen(true);
  const started = Date.now();
  while (deps.audioPhase() !== 'listening') {
    if (Date.now() - started > LISTEN_TIMEOUT_MS) throw new Error(`Запись не началась: ${deps.audioPhase()}`);
    await sleep(100);
  }
  const framesAtListen = { teacher: seam.audioFrameCount('teacher'), student: seam.audioFrameCount('student') };
  const startedAt = Date.now();
  const untilMinute = async (origin: number, minute: number) => sleep(Math.max(0, origin + minute * 60_000 - Date.now()));
  for (let minute = 1; minute <= warmupMinutes; minute++) {
    await untilMinute(startedAt, minute);
    await sample('warmup', minute);
  }

  // 3. База: после сборки мусора, запись идёт.
  const gcBase = await collectGarbage();
  const edge = async (phase: string, minute: number, gcResult: Record<string, boolean>) => {
    for (let i = 0; i < EDGE_SAMPLES; i++) {
      if (i > 0) await sleep(EDGE_SAMPLE_MS);
      await sample(phase, minute, { gc: gcResult });
    }
  };
  await edge('base', 0, gcBase);
  const soakFrom = Date.now();
  const readsAtBase = seam.settingsReadCount();
  const replicasAtBase = replicas.teacher + replicas.student;
  for (let minute = 1; minute <= soakMinutes; minute++) {
    await untilMinute(soakFrom, minute);
    await sample('soak', minute);
  }

  // 4. Конец: снова сборка мусора, запись ещё идёт, условия те же, что у базы.
  const gcFinal = await collectGarbage();
  await edge('final', soakMinutes, gcFinal);
  const state = stt.state();
  const frames = { teacher: seam.audioFrameCount('teacher') - framesAtListen.teacher, student: seam.audioFrameCount('student') - framesAtListen.student };
  const phase = deps.audioPhase();
  const settingsReadsDuringSoak = seam.settingsReadCount() - readsAtBase;
  const replicasDuringSoak = replicas.teacher + replicas.student - replicasAtBase;
  const engineDuringListen = deps.engineRunning();
  await deps.listen(false);
  // Конец прослушивания: процесс с моделью снят, память вернулась системе.
  await sleep(AFTER_STOP_MS);
  await sample('after-stop', null);
  journal({
    kind: 'done',
    engineDuringListen,
    engineAfterStop: deps.engineRunning(),
    phase,
    wallMinutes: (Date.now() - startedAt) / 60_000,
    sentMinutes: { teacher: (frames.teacher * FRAME_SEC) / 60, student: (frames.student * FRAME_SEC) / 60 },
    lostSec: { teacher: state.teacher.lostSec, student: state.student.lostSec },
    replicas: { ...replicas },
    settingsReadsDuringSoak,
    replicasDuringSoak,
  });
  deps.quit();
}
