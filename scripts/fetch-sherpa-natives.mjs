// npm ставит нативный пакет sherpa-onnx только под текущую систему. Для сборки остальных его нужно докачать:
// те же версия и сумма, что в package-lock.json, из реестра npm. Запускается только перед упаковкой.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PACKAGE_TARGETS, sherpaPackageName } from './sherpa-natives.mjs';

const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
const shell = process.platform === 'win32';
const temp = mkdtempSync(join(tmpdir(), 'lp-sherpa-'));
try {
  for (const { platform, arch } of PACKAGE_TARGETS) {
    const name = sherpaPackageName(platform, arch);
    const dest = join('node_modules', name);
    const pinned = lock.packages[`node_modules/${name}`];
    if (!pinned) throw new Error(`${name} нет в package-lock.json`);
    if (existsSync(join(dest, 'sherpa-onnx.node'))) continue;
    const file = execFileSync('npm', ['pack', `${name}@${pinned.version}`, '--pack-destination', temp, '--silent'], { encoding: 'utf8', shell }).trim().split('\n').pop();
    const tarball = join(temp, file);
    const [algorithm, expected] = pinned.integrity.split(/-(.*)/s);
    const actual = createHash(algorithm).update(readFileSync(tarball)).digest('base64');
    if (actual !== expected) throw new Error(`Сумма ${name} не сошлась с package-lock.json`);
    mkdirSync(dest, { recursive: true });
    execFileSync('tar', ['-xzf', tarball, '-C', dest, '--strip-components=1']);
    console.log(`${name} ${pinned.version}: сумма сошлась, поставлен`);
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
