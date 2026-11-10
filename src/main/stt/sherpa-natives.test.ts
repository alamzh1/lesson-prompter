import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PACKAGE_TARGETS, sherpaForeignPackages, sherpaNativeFiles, sherpaPackageName, sherpaUnpackedPaths } from '../../../scripts/sherpa-natives.mjs';

const yml = readFileSync('electron-builder.yml', 'utf8');
const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { dependencies: Record<string, string>; scripts: Record<string, string> };
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')) as { packages: Record<string, { version?: string; integrity?: string }> };

describe('нативные файлы sherpa-onnx по платформам', () => {
  it('имя пакета как у авторов: на Windows win, не win32', () => {
    expect(sherpaPackageName('darwin', 'arm64')).toBe('sherpa-onnx-darwin-arm64');
    expect(sherpaPackageName('darwin', 'x64')).toBe('sherpa-onnx-darwin-x64');
    expect(sherpaPackageName('win32', 'x64')).toBe('sherpa-onnx-win-x64');
    expect(sherpaPackageName('win32', 'arm64')).toBe('sherpa-onnx-win-arm64');
  });

  it('файлы своей системы: dylib на Mac, dll на Windows, сам модуль везде', () => {
    expect(sherpaNativeFiles('darwin')).toContain('libonnxruntime.dylib');
    expect(sherpaNativeFiles('win32')).toContain('onnxruntime.dll');
    expect(sherpaNativeFiles('win32')).toContain('onnxruntime_providers_shared.dll');
    for (const { platform } of PACKAGE_TARGETS) expect(sherpaNativeFiles(platform)).toContain('sherpa-onnx.node');
    expect(() => sherpaNativeFiles('linux')).toThrow();
  });

  it('пути ведут из asar наружу: .node и .dll нельзя загрузить из архива', () => {
    expect(sherpaUnpackedPaths('win32', 'x64')[0]).toBe('app.asar.unpacked/node_modules/sherpa-onnx-win-x64/sherpa-onnx.node');
  });

  it('чужие платформы перечислены и в список своих не входят', () => {
    expect(sherpaForeignPackages('darwin', 'arm64')).toEqual(['sherpa-onnx-darwin-x64', 'sherpa-onnx-win-x64', 'sherpa-onnx-win-arm64']);
    expect(sherpaForeignPackages('win32', 'x64')).not.toContain('sherpa-onnx-win-x64');
  });

  it('версия закреплена точно, сумма каждого нативного пакета есть в package-lock.json', () => {
    expect(pkg.dependencies['sherpa-onnx-node']).toMatch(/^\d+\.\d+\.\d+$/);
    for (const { platform, arch } of PACKAGE_TARGETS) {
      const entry = lock.packages[`node_modules/${sherpaPackageName(platform, arch)}`];
      expect(entry?.version).toBe(pkg.dependencies['sherpa-onnx-node']);
      expect(entry?.integrity).toMatch(/^sha512-/);
    }
  });

  it('правила electron-builder.yml: распаковка из asar, у каждой системы только своя архитектура, Linux нет', () => {
    expect(yml).toContain('- node_modules/sherpa-onnx-*/**');
    expect(yml).toContain("- '!node_modules/sherpa-onnx-linux-*/**'");
    expect(yml).toContain("- '!node_modules/sherpa-onnx-win-ia32/**'");
    const mac = yml.slice(yml.indexOf('\nmac:'), yml.indexOf('\ndmg:'));
    expect(mac).toContain("- '!node_modules/sherpa-onnx-win-*/**'");
    expect(mac).toContain("- '!node_modules/sherpa-onnx-darwin-!(${arch})/**'");
    const win = yml.slice(yml.indexOf('\nwin:'), yml.indexOf('\nnsis:'));
    expect(win).toContain("- '!node_modules/sherpa-onnx-darwin-*/**'");
    expect(win).toContain("- '!node_modules/sherpa-onnx-win-!(${arch})/**'");
  });

  it('упаковка сперва докачивает пакеты других систем', () => {
    for (const script of ['dist', 'dist:dir', 'dist:win']) expect(pkg.scripts[script]).toContain('build-package.mjs');
    expect(readFileSync('scripts/build-package.mjs', 'utf8')).toContain('fetch-sherpa-natives.mjs');
  });
});
