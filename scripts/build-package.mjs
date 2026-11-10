// Сборка для упаковки: без тестового шва. Через node, чтобы работало и там, где `VAR=1 команда` не принято.
import { spawnSync } from 'node:child_process';

// Нативные пакеты движка речи для всех систем сборки: npm ставит только пакет текущей.
const natives = spawnSync(process.execPath, ['scripts/fetch-sherpa-natives.mjs'], { stdio: 'inherit' });
if (natives.status !== 0) process.exit(natives.status ?? 1);
const result = spawnSync('npm', ['run', 'build'], { stdio: 'inherit', env: { ...process.env, LP_PACKAGE: '1' }, shell: process.platform === 'win32' });
process.exit(result.status ?? 1);
