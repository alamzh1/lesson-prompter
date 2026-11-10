// Урок в реальном времени на подставных источниках звука: ~94 минуты, можно работать за компьютером.
// Короче: LP_LOAD_SOAK_MINUTES=5. Журнал: test-results/load-journal.jsonl (или LP_LOAD_JOURNAL), итог — рядом, load-journal-summary.json.
import { spawnSync } from 'node:child_process';

const env = { ...process.env, LP_LOAD: '1' };
delete env.ELECTRON_RUN_AS_NODE;
const shell = process.platform === 'win32';
for (const [command, args] of [
  ['npm', ['run', 'build']],
  ['npx', ['playwright', 'test', 'e2e/load.spec.ts']],
]) {
  const result = spawnSync(command, args, { stdio: 'inherit', env, shell });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
