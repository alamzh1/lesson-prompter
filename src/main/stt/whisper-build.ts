import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Run {
  (command: string, args: string[], options?: { input?: Buffer; timeoutMs?: number }): Promise<{ code: number; stdout: string }>;
}

const GGML = 'ggml/src';
const CPU = `${GGML}/ggml-cpu`;
const SOURCES = [
  `${GGML}/ggml.c`,
  `${GGML}/ggml-alloc.c`,
  `${GGML}/ggml-quants.c`,
  `${GGML}/ggml.cpp`,
  `${GGML}/ggml-backend.cpp`,
  `${GGML}/ggml-backend-reg.cpp`,
  `${GGML}/ggml-backend-dl.cpp`,
  `${GGML}/ggml-backend-meta.cpp`,
  `${GGML}/ggml-opt.cpp`,
  `${GGML}/ggml-threading.cpp`,
  `${GGML}/gguf.cpp`,
  `${CPU}/ggml-cpu.c`,
  `${CPU}/ggml-cpu.cpp`,
  `${CPU}/quants.c`,
  `${CPU}/traits.cpp`,
  `${CPU}/repack.cpp`,
  `${CPU}/vec.cpp`,
  `${CPU}/ops.cpp`,
  `${CPU}/binary-ops.cpp`,
  `${CPU}/unary-ops.cpp`,
  `${CPU}/tiled/tiled.cpp`,
  `${CPU}/tiled/tiled-kernel.cpp`,
  `${CPU}/llamafile/sgemm.cpp`,
  'src/whisper.cpp',
  'src/aneforge/whisper-aneforge.cpp',
  'examples/common.cpp',
  'examples/common-whisper.cpp',
  'examples/grammar-parser.cpp',
  'examples/cli/cli.cpp',
];
/** Файлы с кодом под конкретную архитектуру процессора. */
const ARCH_SOURCES: Record<string, string[]> = {
  arm64: [`${CPU}/arch/arm/quants.c`, `${CPU}/arch/arm/repack.cpp`, `${CPU}/arch/arm/cpu-feats.cpp`],
  x64: [`${CPU}/arch/x86/quants.c`, `${CPU}/arch/x86/repack.cpp`, `${CPU}/arch/x86/cpu-feats.cpp`],
};

export interface BuildJob {
  command: 'clang' | 'clang++';
  args: string[];
  object: string;
}

/** Только CPU: без Metal и cmake, одними Command Line Tools. Версия сверена на whisper.cpp 1.9.5. */
export function planBuild(sourceDir: string, workDir: string, arch: string): { jobs: BuildJob[]; link: { command: 'clang++'; args: string[] } } {
  const generated = join(workDir, 'gen');
  const cpuFlag = arch === 'arm64' ? '-mcpu=native' : '-march=native';
  const common = [
    '-O3',
    cpuFlag,
    '-w',
    '-c',
    `-I${join(sourceDir, 'include')}`,
    `-I${join(sourceDir, 'ggml/include')}`,
    `-I${join(sourceDir, 'ggml/src')}`,
    `-I${join(sourceDir, 'examples')}`,
    `-I${generated}`,
    // Заголовки каталога ggml-cpu ищутся после остальных, иначе его common.h заслонит examples/common.h.
    '-idirafter',
    join(sourceDir, 'ggml/src/ggml-cpu'),
    '-DGGML_USE_CPU',
    '-D_DARWIN_C_SOURCE',
    '-DNDEBUG',
    '-DGGML_VERSION="0.26.0"',
    '-DGGML_COMMIT="none"',
    '-DWHISPER_VERSION="1.9.5"',
  ];
  const files = [...SOURCES, ...(ARCH_SOURCES[arch] ?? [])];
  const jobs = files.map((file, index): BuildJob => {
    const object = join(workDir, 'obj', `${index}.o`);
    const isC = file.endsWith('.c');
    return { command: isC ? 'clang' : 'clang++', args: [...common, ...(isC ? ['-std=c11'] : ['-std=c++17']), join(sourceDir, file), '-o', object], object };
  });
  return { jobs, link: { command: 'clang++', args: ['-O3', ...jobs.map((j) => j.object), '-o', join(workDir, 'whisper-cli')] } };
}

/** Собирает whisper-cli; в outFile — готовый исполняемый файл, рабочие каталоги убираются. */
export async function buildEngine(options: { sourceDir: string; workDir: string; outFile: string; arch: string; run: Run; concurrency?: number; onProgress?: (done: number, total: number) => void }): Promise<void> {
  const { sourceDir, workDir, outFile, arch, run } = options;
  const plan = planBuild(sourceDir, workDir, arch);
  mkdirSync(join(workDir, 'obj'), { recursive: true });
  mkdirSync(join(workDir, 'gen'), { recursive: true });
  writeFileSync(join(workDir, 'gen', 'ggml-version.h'), '#pragma once\n#define GGML_VERSION "0.26.0"\n#define GGML_COMMIT "none"\n');
  try {
    const queue = [...plan.jobs];
    let done = 0;
    const worker = async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        const result = await run(job.command, job.args, { timeoutMs: 300_000 });
        if (result.code !== 0) throw new Error('compile');
        options.onProgress?.(++done, plan.jobs.length + 1);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 4) }, worker));
    const linked = await run(plan.link.command, plan.link.args, { timeoutMs: 120_000 });
    if (linked.code !== 0) throw new Error('link');
    options.onProgress?.(plan.jobs.length + 1, plan.jobs.length + 1);
    mkdirSync(join(outFile, '..'), { recursive: true });
    renameSync(join(workDir, 'whisper-cli'), outFile);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
