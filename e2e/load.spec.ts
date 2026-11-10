import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { cpus, release, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test } from '@playwright/test';
import { journalInterruption, measurementDefects, soakVerdict, type SoakPoint } from '../src/main/load-stats';
import { GIGAAM_MODEL } from '../src/shared/gigaam';
import { WELCOME_VERSION } from '../src/main/window-geometry';
import { startFakeDeepgram, transcribeInRealTime } from './fake-deepgram';
import { freshDataDir, removeDataDir, ROOT } from './helpers';

// Замер памяти и CPU за урок в реальном времени: 90 минут записи на подставных источниках звука.
// Микрофон — файл через fake-device Chromium, системный звук — образец кадрами раз в 32 мс, расшифровка — тестовый сервер на 127.0.0.1.
// Приложение запускается без инспектора Playwright и ведёт прогон само (src/main/load-run.ts): инспектор сам искажает память.
// Хоткеев, значка и видимого окна в этом режиме нет: можно работать за компьютером. Запуск: npm run test:load.
const RUN = process.env.LP_LOAD === '1';
const IDLE_SECONDS = Number(process.env.LP_LOAD_IDLE_SECONDS ?? 30);
const WARMUP_MINUTES = Number(process.env.LP_LOAD_WARMUP_MINUTES ?? 3);
const SOAK_MINUTES = Number(process.env.LP_LOAD_SOAK_MINUTES ?? 90);
// LP_LOAD_STT=gigaam с LP_GIGAAM_E2E_MODEL: настоящая модель вместо тестового сервера. Пределы те же.
const LOCAL = process.env.LP_LOAD_STT === 'gigaam';
const JOURNAL = process.env.LP_LOAD_JOURNAL ?? join(ROOT, 'test-results', 'load-journal.jsonl');
const SLOPE_WINDOW_MINUTES = 60;
/** Сколько минут с каждого края прогона идёт в медиану. */
const EDGE_SAMPLES = 5;
const GROWTH_LIMIT_MB = 50;
/** Итог приходит раз в ~5 секунд звука: кольцо, в котором намного больше, — значит подтверждение застряло. */
const RING_LIMIT_SEC = 20;
/** Провайдер, язык, ключ, словарь при каждом соединении; после обрыва это законно. */
const READS_PER_CONNECTION = 10;
const POLL_MS = 2000;
/** Снимки идут раз в минуту: больше — компьютер спал или приложение стояло. */
const MAX_JOURNAL_GAP_SEC = 90;
const fakeMic = ['--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${join(ROOT, 'e2e/fixtures/speech-ru-16k.wav')}`, '--no-sandbox'];

interface JournalProcess { pid: number; type: string; workingSetMb: number; footprintMb: number | null }
interface JournalSample {
  kind: 'sample';
  at: number;
  phase: 'idle' | 'warmup' | 'base' | 'soak' | 'final' | 'after-stop';
  engineRunning: boolean;
  minute: number | null;
  cpu: number;
  main: { rss: number; heapUsed: number; heapTotal: number; external: number; arrayBuffers: number };
  processes: JournalProcess[];
  overlayVisibility: string;
  /** Кадры requestAnimationFrame оверлея с запуска: секунда пробы на снимок. */
  overlayRafFrames: number;
  stt: { ringSec: { teacher: number; student: number } };
  settingsReads: number;
  gc?: Record<string, boolean>;
}
interface JournalStart { kind: 'start'; inspector: string | null; hotkeysTaken: string[]; hotkeysKnown: number }
interface JournalDone {
  kind: 'done';
  phase: string;
  wallMinutes: number;
  sentMinutes: { teacher: number; student: number };
  lostSec: { teacher: number; student: number };
  replicas: { teacher: number; student: number };
  settingsReadsDuringSoak: number;
  replicasDuringSoak: number;
  engineDuringListen: boolean;
  engineAfterStop: boolean;
}
type JournalEntry = JournalSample | JournalStart | JournalDone;

const readJournal = (): JournalEntry[] =>
  existsSync(JOURNAL)
    ? readFileSync(JOURNAL, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as JournalEntry)
    : [];
const isSample = (entry: JournalEntry): entry is JournalSample => entry.kind === 'sample';

/** Сумма по всем процессам приложения, отдельно footprint и рабочий набор. null у footprint — утилиты нет. */
const totals = (s: JournalSample) => ({
  footprintMb: s.processes.reduce((sum, p) => sum + (p.footprintMb ?? 0), 0),
  workingSetMb: s.processes.reduce((sum, p) => sum + p.workingSetMb, 0),
});
const byType = (s: JournalSample, type: string) => {
  const list = s.processes.filter((p) => p.type === type);
  return { footprintMb: list.reduce((sum, p) => sum + (p.footprintMb ?? 0), 0), workingSetMb: list.reduce((sum, p) => sum + p.workingSetMb, 0) };
};
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
const round = (value: number) => Math.round(value * 10) / 10;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test.describe('память и CPU за урок на подставных источниках звука', () => {
  test.skip(!RUN, 'долгий замер: npm run test:load');
  test.setTimeout((IDLE_SECONDS / 60 + WARMUP_MINUTES + SOAK_MINUTES + 10) * 60_000);

  test('запись в реальном времени: рост памяти не больше 50 МБ', async () => {
    const fake = await startFakeDeepgram({ keepAudio: false });
    const tally = transcribeInRealTime(fake);
    const data = freshDataDir({ welcomeVersion: WELCOME_VERSION, wizardStatus: 'skipped' });
    if (LOCAL) {
      const target = join(data, 'gigaam', GIGAAM_MODEL.id);
      mkdirSync(target, { recursive: true });
      for (const file of GIGAAM_MODEL.files) symlinkSync(join(process.env.LP_GIGAAM_E2E_MODEL as string, file.name), join(target, file.name));
    }
    mkdirSync(dirname(JOURNAL), { recursive: true });
    rmSync(JOURNAL, { force: true });

    const env: Record<string, string> = { ...(process.env as Record<string, string>), LP_E2E: '1', LP_LOAD: '1', LP_LOAD_JOURNAL: JOURNAL, LP_STT_BASE: fake.url };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.LP_API_BASE;
    delete env.LP_OPENAI_BASE;
    const electronBinary = createRequire(import.meta.url)('electron') as unknown as string;
    let child: ChildProcess | null = null;
    let exited: number | null | undefined;
    try {
      child = spawn(electronBinary, [ROOT, `--user-data-dir=${data}`, '--use-mock-keychain', '--js-flags=--expose-gc', ...fakeMic], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      child.on('exit', (code) => {
        exited = code;
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        const line = chunk.toString();
        // Служебный шум Chromium не нужен, сообщения приложения — на русском.
        if (/[а-яё]/i.test(line)) console.log(`  [приложение] ${line.trim()}`);
      });

      let printed = 0;
      for (;;) {
        await sleep(POLL_MS);
        const entries = readJournal();
        for (const entry of entries.slice(printed)) {
          if (!isSample(entry)) continue;
          const t = totals(entry);
          console.log(`  ${entry.phase} ${entry.minute ?? ''}: footprint ${t.footprintMb.toFixed(0)} МБ, рабочий набор ${t.workingSetMb.toFixed(0)} МБ, куча main ${entry.main.heapUsed.toFixed(0)} МБ, CPU ${entry.cpu.toFixed(1)} %, кольцо ${entry.stt.ringSec.teacher.toFixed(0)}/${entry.stt.ringSec.student.toFixed(0)} с`);
        }
        printed = entries.length;
        if (entries.some((entry) => entry.kind === 'done')) break;
        if (exited !== undefined) throw new Error(`Приложение вышло раньше конца прогона, код ${exited}`);
        // Сразу, а не в конце: сон съел бы таймаут теста, а тогда не сработает и finally, приложение и папка данных останутся.
        const interrupted = journalInterruption(entries.filter(isSample), Date.now(), MAX_JOURNAL_GAP_SEC);
        if (interrupted) throw new Error(interrupted);
      }
      const finished = Date.now();
      while (exited === undefined && Date.now() - finished < 20_000) await sleep(200);

      const entries = readJournal();
      const start = entries.find((entry): entry is JournalStart => entry.kind === 'start')!;
      const done = entries.find((entry): entry is JournalDone => entry.kind === 'done')!;
      const samples = entries.filter(isSample);
      const inPhase = (phase: JournalSample['phase']) => samples.filter((s) => s.phase === phase);
      // Края прогона — медиана нескольких снимков после сборки мусора: footprint GPU изредка скачет на ~40 МБ.
      const baseSet = inPhase('base');
      const finalSet = inPhase('final');
      const base = baseSet[0]!;
      const final = finalSet[0]!;
      const edge = (set: JournalSample[]) => ({ footprintMb: median(set.map((s) => totals(s).footprintMb)), workingSetMb: median(set.map((s) => totals(s).workingSetMb)) });
      const edgeOf = (set: JournalSample[], type: string) => ({ footprintMb: median(set.map((s) => byType(s, type).footprintMb)), workingSetMb: median(set.map((s) => byType(s, type).workingSetMb)) });
      const soak = inPhase('soak');
      const points: SoakPoint[] = [{ minute: 0, ...edge(baseSet) }, ...soak.map((s) => ({ minute: s.minute ?? 0, ...totals(s) }))];
      const verdict = soakVerdict(points, SLOPE_WINDOW_MINUTES);
      const processGrowth = Object.fromEntries(
        ['main', 'overlay', 'capture', 'GPU', 'Utility'].map((type) => [type, { footprintMb: round(edgeOf(finalSet, type).footprintMb - edgeOf(baseSet, type).footprintMb), workingSetMb: round(edgeOf(finalSet, type).workingSetMb - edgeOf(baseSet, type).workingSetMb) }]),
      );
      const afterGc = { footprintGrowthMb: edge(finalSet).footprintMb - edge(baseSet).footprintMb, workingSetGrowthMb: edge(finalSet).workingSetMb - edge(baseSet).workingSetMb };
      const oneShot = { footprintGrowthMb: totals(final).footprintMb - totals(base).footprintMb, workingSetGrowthMb: totals(final).workingSetMb - totals(base).workingSetMb };
      const medianOf = (list: JournalSample[], read: (t: ReturnType<typeof totals>) => number) => median(list.map((s) => read(totals(s))));
      const edgeGrowth = (read: (t: ReturnType<typeof totals>) => number) => medianOf(soak.slice(-EDGE_SAMPLES), read) - medianOf(soak.slice(0, EDGE_SAMPLES), read);
      const medianGrowth = { footprintGrowthMb: edgeGrowth((t) => t.footprintMb), workingSetGrowthMb: edgeGrowth((t) => t.workingSetMb) };
      // Сон компьютера (закрытая крышка) виден как дыра в минутном журнале: такой прогон называется прерванным.
      const maxGapSec = soak.slice(1).reduce((max, s, i) => Math.max(max, (s.at - soak[i]!.at) / 1000), 0);
      const ringMax = Math.max(...soak.flatMap((s) => [s.stt.ringSec.teacher, s.stt.ringSec.student]), 0);
      const visibility = soak.reduce<Record<string, number>>((acc, s) => ({ ...acc, [s.overlayVisibility]: (acc[s.overlayVisibility] ?? 0) + 1 }), {});
      const defects = measurementDefects(samples, { maxGapSec: MAX_JOURNAL_GAP_SEC });
      const rafPerProbe = soak.slice(1).map((s, i) => s.overlayRafFrames - soak[i]!.overlayRafFrames);
      const sentMinutes = done.sentMinutes.teacher + done.sentMinutes.student;

      const summary = {
        machine: { cpu: cpus()[0]?.model ?? 'unknown', cores: cpus().length, ramGb: Math.round(totalmem() / 2 ** 30), darwin: release() },
        conditions: {
          idleSeconds: IDLE_SECONDS,
          warmupMinutes: WARMUP_MINUTES,
          soakMinutes: SOAK_MINUTES,
          inspector: start.inspector,
          hotkeysTaken: start.hotkeysTaken,
          overlayVisibility: visibility,
          maxSampleGapSec: round(maxGapSec),
          overlayRafPerProbe: { min: Math.min(...rafPerProbe), max: Math.max(...rafPerProbe) },
          measurementDefects: defects,
          note: 'Без инспектора. Микрофон — файл через fake-device Chromium, системный звук — образец кадрами раз в 32 мс, настоящий детектор речи, расшифровка — тестовый сервер: промежуточный текст раз в секунду звука, итог раз в ~5 с. Окно невидимо и не поверх других. Сеанса-полоски и запросов к модели в прогоне нет.',
        },
        provider: LOCAL ? 'gigaam' : 'deepgram (тестовый сервер)',
        engine: { idle: inPhase('idle').some((s) => s.engineRunning), duringListen: done.engineDuringListen, afterStop: done.engineAfterStop },
        afterStop: { footprintMb: round(totals(inPhase('after-stop').at(-1)!).footprintMb), workingSetMb: round(totals(inPhase('after-stop').at(-1)!).workingSetMb) },
        listeningMemory: {
          footprintMb: round(edge(finalSet).footprintMb),
          workingSetMb: round(edge(finalSet).workingSetMb),
          byProcess: Object.fromEntries(['main', 'overlay', 'capture', 'GPU', 'Utility'].map((type) => [type, { footprintMb: round(edgeOf(finalSet, type).footprintMb), workingSetMb: round(edgeOf(finalSet, type).workingSetMb) }])),
        },
        idle: { cpuMedian: round(median(inPhase('idle').map((s) => s.cpu))), footprintMb: round(totals(inPhase('idle').at(-1)!).footprintMb), workingSetMb: round(totals(inPhase('idle').at(-1)!).workingSetMb) },
        listening: { cpuMedian: round(median(soak.map((s) => s.cpu))), cpuMax: round(Math.max(...soak.map((s) => s.cpu))) },
        sound: {
          sentMinutes: { teacher: round(done.sentMinutes.teacher), student: round(done.sentMinutes.student), total: round(sentMinutes) },
          serverReceivedMinutes: round(tally.audioSec() / 60),
          lostSec: done.lostSec,
          replicas: done.replicas,
          serverFinals: tally.finals(),
          connections: fake.attempts.length,
          ringMaxSec: round(ringMax),
        },
        memory: {
          slopeWindowMinutes: verdict.windowMinutes,
          footprint: { startMb: round(verdict.footprint.startMb), endMb: round(verdict.footprint.endMb), growthMb: round(verdict.footprint.growthMb), slopeMbPerHour: round(verdict.footprint.slopeLastWindowMbPerHour ?? 0) },
          workingSet: { startMb: round(verdict.workingSet.startMb), endMb: round(verdict.workingSet.endMb), growthMb: round(verdict.workingSet.growthMb), slopeMbPerHour: round(verdict.workingSet.slopeLastWindowMbPerHour ?? 0) },
          afterGc: { footprintGrowthMb: round(afterGc.footprintGrowthMb), workingSetGrowthMb: round(afterGc.workingSetGrowthMb), gcBase: base.gc, gcFinal: final.gc, oneShot: { footprintGrowthMb: round(oneShot.footprintGrowthMb), workingSetGrowthMb: round(oneShot.workingSetGrowthMb) }, footprintBase: baseSet.map((s) => round(totals(s).footprintMb)), footprintFinal: finalSet.map((s) => round(totals(s).footprintMb)) },
          medianFirstLast5: { footprintGrowthMb: round(medianGrowth.footprintGrowthMb), workingSetGrowthMb: round(medianGrowth.workingSetGrowthMb) },
          byProcessAfterGc: processGrowth,
          mainHeap: { heapUsed: [base.main.heapUsed, final.main.heapUsed], external: [base.main.external, final.main.external], arrayBuffers: [base.main.arrayBuffers, final.main.arrayBuffers] },
        },
        settingsReadsDuringSoak: done.settingsReadsDuringSoak,
        replicasDuringSoak: done.replicasDuringSoak,
        phaseAtEnd: done.phase,
      };
      const summaryPath = JOURNAL.replace(/\.jsonl$/, '') + '-summary.json';
      writeFileSync(summaryPath, JSON.stringify(summary, null, 2));
      console.log(`ЗАМЕР ${JSON.stringify(summary)}`);

      expect(defects, 'замер годен: footprint прочитан, журнал без разрывов, окно рисовалось').toEqual([]);
      expect(start.inspector, 'инспектор искажает память: прогон идёт без него').toBeNull();
      expect(start.hotkeysKnown, 'комбинации настроены').toBeGreaterThan(0);
      expect(start.hotkeysTaken, 'глобальные хоткеи в прогоне не заняты').toEqual([]);
      expect(done.phase, 'запись шла до конца прогона').toBe('listening');
      expect(done.lostSec, 'звук не терялся').toEqual({ teacher: 0, student: 0 });
      expect(ringMax, 'подтверждения идут, кольцо не залипает').toBeLessThanOrEqual(RING_LIMIT_SEC);
      // Автоподсказка читает настройку на каждую готовую реплику, новое соединение — несколько раз. На кадр чтений быть не должно: кадров в сотни раз больше реплик.
      // У локального движка соединений с сервером нет: по одному на источник.
      expect(done.settingsReadsDuringSoak, 'настройки не читаются на кадр: только на реплику и на соединение').toBeLessThanOrEqual(done.replicasDuringSoak + READS_PER_CONNECTION * (LOCAL ? 2 : fake.attempts.length));
      expect(done.sentMinutes.teacher, 'ушла речь преподавателя').toBeGreaterThan(0);
      expect(done.sentMinutes.student, 'ушла речь ученика').toBeGreaterThan(0);
      expect(done.replicas.teacher, 'реплики преподавателя').toBeGreaterThan(0);
      expect(done.replicas.student, 'реплики ученика').toBeGreaterThan(0);
      // Сервер считает полученное сам: приложение не могло приписать себе звук.
      if (LOCAL) {
        expect(tally.audioSec(), 'локальный движок: на сервер ничего не ушло').toBe(0);
        expect(fake.attempts, 'локальный движок: соединений с сервером нет').toHaveLength(0);
        expect(inPhase('idle').some((s) => s.engineRunning), 'в простое модели в памяти нет').toBe(false);
        expect(done.engineDuringListen, 'при прослушивании движок идёт').toBe(true);
        expect(done.engineAfterStop, 'после прослушивания модель выгружена').toBe(false);
      } else {
        expect(tally.audioSec() / 60, 'сервер получил отправленное').toBeGreaterThan(sentMinutes * 0.95);
      }
      // Утечкой считается то, что приложение удерживает после сборки мусора. Рабочий набор macOS после сборки обратно не отдаёт,
      // поэтому его рост называется в итоге (см. README), но предел проверяется по footprint.
      expect(afterGc.footprintGrowthMb, `рост footprint после сборки мусора, МБ (рабочий набор ${afterGc.workingSetGrowthMb.toFixed(0)} МБ)`).toBeLessThanOrEqual(GROWTH_LIMIT_MB);
      expect(medianGrowth.footprintGrowthMb, `рост footprint по медианам первых и последних минут, МБ (рабочий набор ${medianGrowth.workingSetGrowthMb.toFixed(0)} МБ)`).toBeLessThanOrEqual(GROWTH_LIMIT_MB);
    } finally {
      if (child && exited === undefined) child.kill('SIGKILL');
      await fake.close();
      removeDataDir(data);
    }
  });
});
