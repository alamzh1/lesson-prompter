// Наблюдение за памятью запущенного приложения во время настоящего урока (90 минут и больше).
// Использование: node scripts/watch-memory.mjs [подстрока имени процесса] [интервал, с]
// По умолчанию следит за процессами, в пути которых есть «Lesson Prompter», раз в 30 секунд.
// Пишет строки в memory-log.csv и печатает итог по Ctrl+C: сколько памяти было в первые 10 минут и в последние.
import { execFileSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';

const needle = process.argv[2] ?? 'Lesson Prompter';
const intervalSec = Number(process.argv[3] ?? 30);
const file = 'memory-log.csv';
writeFileSync(file, 'minute,rss_mb,footprint_mb,processes\n');

function processes() {
  const out = execFileSync('ps', ['-axo', 'pid=,rss=,command='], { encoding: 'utf8' });
  return out
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((m) => m && m[3].includes(needle) && !m[3].includes('watch-memory'))
    .map((m) => ({ pid: Number(m[1]), rssMb: Number(m[2]) / 1024 }));
}

function footprintMb(pid) {
  try {
    const out = execFileSync('footprint', ['-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const match = /Footprint: ([\d.]+) (KB|MB|GB)/.exec(out);
    if (!match) return 0;
    return match[2] === 'KB' ? Number(match[1]) / 1024 : match[2] === 'GB' ? Number(match[1]) * 1024 : Number(match[1]);
  } catch {
    return 0;
  }
}

const rows = [];
const started = Date.now();
const median = (v) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] ?? 0;

function report() {
  if (rows.length < 4) return console.log('Слишком мало замеров.');
  const span = Math.max(1, Math.floor((10 * 60) / intervalSec));
  const first = rows.slice(0, span);
  const last = rows.slice(-span);
  const growth = (key) => median(last.map((r) => r[key])) - median(first.map((r) => r[key]));
  console.log(`\nЗамеров: ${rows.length}, минут: ${((Date.now() - started) / 60000).toFixed(0)}`);
  console.log(`Рабочий набор: первые 10 мин ${median(first.map((r) => r.rss)).toFixed(0)} МБ, последние ${median(last.map((r) => r.rss)).toFixed(0)} МБ, рост ${growth('rss').toFixed(0)} МБ`);
  console.log(`Footprint: первые 10 мин ${median(first.map((r) => r.fp)).toFixed(0)} МБ, последние ${median(last.map((r) => r.fp)).toFixed(0)} МБ, рост ${growth('fp').toFixed(0)} МБ (цель ТЗ: не больше 50 МБ)`);
}

process.on('SIGINT', () => {
  report();
  process.exit(0);
});

console.log(`Слежу за «${needle}» раз в ${intervalSec} с. Журнал: ${file}. Остановить: Ctrl+C.`);
setInterval(() => {
  const list = processes();
  if (list.length === 0) return console.log('Процессов приложения не видно.');
  const rss = list.reduce((sum, p) => sum + p.rssMb, 0);
  const fp = process.platform === 'darwin' ? list.reduce((sum, p) => sum + footprintMb(p.pid), 0) : 0;
  const minute = (Date.now() - started) / 60000;
  rows.push({ rss, fp });
  appendFileSync(file, `${minute.toFixed(1)},${rss.toFixed(0)},${fp.toFixed(0)},${list.length}\n`);
  console.log(`${minute.toFixed(1)} мин: рабочий набор ${rss.toFixed(0)} МБ, footprint ${fp.toFixed(0)} МБ, процессов ${list.length}`);
}, intervalSec * 1000);
