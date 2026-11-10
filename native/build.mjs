// Сборка нативного модуля одной командой: нужны только Command Line Tools. Вне macOS ничего не делает.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, 'system-audio.swift');
const outDir = join(here, 'build');
const output = join(outDir, 'system-audio.node');
const MIN_MACOS = '13.0';
const ARCHS = ['arm64', 'x86_64'];

if (process.platform !== 'darwin') process.exit(0);
if (!process.argv.includes('--force') && existsSync(output) && statSync(output).mtimeMs >= statSync(source).mtimeMs) process.exit(0);

mkdirSync(outDir, { recursive: true });
try {
const slices = ARCHS.map((arch) => {
  const slice = join(outDir, `system-audio-${arch}.node`);
  execFileSync(
    'swiftc',
    ['-O', '-swift-version', '5', '-target', `${arch}-apple-macos${MIN_MACOS}`, '-module-name', 'SystemAudio', '-emit-library', source, '-o', slice, '-Xlinker', '-undefined', '-Xlinker', 'dynamic_lookup', '-Xlinker', '-install_name', '-Xlinker', '@rpath/system-audio.node'],
    { stdio: ['ignore', 'inherit', 'inherit'] },
  );
  return slice;
});
execFileSync('lipo', ['-create', ...slices, '-output', output]);
for (const slice of slices) rmSync(slice);
console.log('native: system-audio.node собран');
} catch (error) {
  // Без модуля приложение работает с одним микрофоном и честно сообщает об этом, поэтому запуск не срывается.
  // --force — для проверки самой сборки: там ошибка должна быть ошибкой.
  if (process.argv.includes('--force')) throw error;
  console.error(`native: системный звук не собран (нужны Command Line Tools: xcode-select --install). ${error.message}`);
}
