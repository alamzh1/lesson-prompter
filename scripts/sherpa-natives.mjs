// Какие нативные файлы движка GigaAM должны быть в сборке под каждую платформу. Чистые функции: платформу передают параметром,
// поэтому ветки x64 и Windows проверяются юнит-тестом, запустить их здесь нельзя.

/** Сборки проекта: два .dmg и NSIS x64 и arm64. Совпадает с целями electron-builder.yml. */
export const PACKAGE_TARGETS = [
  { platform: 'darwin', arch: 'arm64' },
  { platform: 'darwin', arch: 'x64' },
  { platform: 'win32', arch: 'x64' },
  { platform: 'win32', arch: 'arm64' },
];

const NATIVE_FILES = {
  darwin: ['sherpa-onnx.node', 'libonnxruntime.dylib', 'libsherpa-onnx-c-api.dylib', 'libsherpa-onnx-cxx-api.dylib'],
  win32: ['sherpa-onnx.node', 'onnxruntime.dll', 'onnxruntime_providers_shared.dll', 'sherpa-onnx-c-api.dll', 'sherpa-onnx-cxx-api.dll'],
};

export function sherpaPackageName(platform, arch) {
  return `sherpa-onnx-${platform === 'win32' ? 'win' : platform}-${arch}`;
}

export function sherpaNativeFiles(platform) {
  const files = NATIVE_FILES[platform];
  if (!files) throw new Error(`Нет сборки sherpa-onnx для ${platform}`);
  return files;
}

/** Пути нативных файлов внутри приложения, рядом с app.asar. */
export function sherpaUnpackedPaths(platform, arch) {
  const name = sherpaPackageName(platform, arch);
  return sherpaNativeFiles(platform).map((file) => `app.asar.unpacked/node_modules/${name}/${file}`);
}

/** Что не должно попасть в сборку: чужие платформы и архитектуры, они прибавили бы десятки мегабайт. */
export function sherpaForeignPackages(platform, arch) {
  const own = sherpaPackageName(platform, arch);
  return PACKAGE_TARGETS.map((target) => sherpaPackageName(target.platform, target.arch)).filter((name) => name !== own);
}
