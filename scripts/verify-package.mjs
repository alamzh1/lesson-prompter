// Проверка упакованного приложения без его запуска: предохранители Electron и отсутствие тестового шва.
// Использование: npm run dist:dir && npm run verify:package [-- "путь/к/Lesson Prompter.app"]
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { sherpaForeignPackages, sherpaUnpackedPaths } from './sherpa-natives.mjs';

const require = createRequire(import.meta.url);
const app = process.argv[2] ?? 'dist/mac-arm64/Lesson Prompter.app';
if (!existsSync(app)) {
  console.error(`Нет ${app}. Сначала: npm run dist:dir`);
  process.exit(2);
}

const EXPECTED = {
  RunAsNode: 'Disabled',
  EnableNodeOptionsEnvironmentVariable: 'Disabled',
  EnableNodeCliInspectArguments: 'Disabled',
  EnableEmbeddedAsarIntegrityValidation: 'Enabled',
  OnlyLoadAppFromAsar: 'Enabled',
};

const failures = [];
const fuses = execFileSync(join('node_modules', '.bin', 'electron-fuses'), ['read', '--app', app], { encoding: 'utf8' });
for (const [name, want] of Object.entries(EXPECTED)) {
  const got = new RegExp(`^\\s*${name} is (\\w+)`, 'm').exec(fuses)?.[1];
  console.log(`${name}: ${got ?? 'не найден'} (нужно ${want})`);
  if (got !== want) failures.push(name);
}

// Содержимое app.asar читается, а не запускается.
const asar = require('@electron/asar');
const archive = join(app, 'Contents', 'Resources', 'app.asar');
const files = asar.listPackage(archive).filter((f) => f.startsWith('/out/main/') && f.endsWith('.js'));
if (files.length === 0) failures.push('нет файлов main');
for (const marker of ['__lpTest', 'LP_LOAD', 'runLoad']) {
  let found = 0;
  for (const file of files) if (asar.extractFile(archive, file.slice(1)).toString('utf8').includes(marker)) found++;
  console.log(`Файлов main в app.asar: ${files.length}, с ${marker}: ${found}`);
  if (found > 0) failures.push(marker);
}

// В архиве только сборка и зависимости: проект с его .env, исходниками и документами сюда попасть не должен.
const ALLOWED_TOP = new Set(['out', 'package.json', 'node_modules']);
const strayTop = [...new Set(asar.listPackage(archive).map((f) => f.split(/[\\/]/)[1]))].filter((name) => !ALLOWED_TOP.has(name));
console.log(`Лишнего в корне app.asar: ${strayTop.length}`);
for (const name of strayTop) failures.push(`лишний ${name} в app.asar`);

// Движок речи: нативные файлы своей архитектуры вне архива, чужих нет. Вторым аргументом можно назвать архитектуру сборки.
const arch = process.argv[3] ?? (app.includes('mac-arm64') ? 'arm64' : 'x64');
const resources = join(app, 'Contents', 'Resources');
for (const path of sherpaUnpackedPaths('darwin', arch)) {
  const present = existsSync(join(resources, path));
  console.log(`${path}: ${present ? 'есть' : 'НЕТ'}`);
  if (!present) failures.push(path);
}
const wrapper = 'node_modules/sherpa-onnx-node/sherpa-onnx.js';
if (!asar.listPackage(archive).some((f) => f.endsWith(wrapper))) failures.push(wrapper);
for (const name of sherpaForeignPackages('darwin', arch)) {
  if (existsSync(join(resources, 'app.asar.unpacked', 'node_modules', name))) failures.push(`лишний ${name}`);
}
// Детектор речи: только своя архитектура, чужая прибавила бы десятки мегабайт.
const ortDarwin = join(resources, 'app.asar.unpacked', 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6', 'darwin');
const ortArches = existsSync(ortDarwin) ? readdirSync(ortDarwin) : [];
console.log(`onnxruntime-node, архитектуры: ${ortArches.join(', ')}`);
if (ortArches.join() !== arch) failures.push(`onnxruntime-node: ${ortArches.join() || 'нет файлов'}, нужно ${arch}`);
if (!asar.listPackage(archive).some((f) => f === '/out/main/gigaam-worker.js')) failures.push('нет процесса движка в app.asar');
if (existsSync(join(resources, 'gigaam'))) failures.push('модель не должна быть в установщике');

if (failures.length > 0) {
  console.error(`Не прошло: ${failures.join(', ')}`);
  process.exit(1);
}
console.log('Упаковка в порядке.');
