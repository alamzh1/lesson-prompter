// Локальный движок GigaAM v3 RNNT. Модель не входит в установщик: только по согласию пользователя и по закреплённой сумме. Без Electron и Node.

export interface GigaamFile {
  name: string;
  bytes: number;
  sha256: string;
}

export interface GigaamSource {
  /** Папка внутри архива и на диске. */
  id: string;
  url: string;
  sha256: string;
  bytes: number;
  files: readonly GigaamFile[];
}

/** Сумма архива — из GitHub API (`digest` ассета), сверена 4 ноября 2026; суммы файлов — от этого же архива. */
export const GIGAAM_MODEL: GigaamSource = {
  id: 'sherpa-onnx-nemo-transducer-giga-am-v3-russian-2025-12-16',
  url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemo-transducer-giga-am-v3-russian-2025-12-16.tar.bz2',
  sha256: '20a439491904b839f35eb8efaa3d99cbfaaad0c6dcba22d06ff218bb0056772d',
  bytes: 167_388_020,
  files: [
    { name: 'encoder.int8.onnx', bytes: 224_570_814, sha256: '0ec54e5f130a91c0f228d21795ede10b31c992a1f73e45dcd827e843a71a9b50' },
    { name: 'decoder.onnx', bytes: 3_331_651, sha256: '5d1cfef155d8e07f213bd2f3229b5f6c5c29355c7fa5c1b9eb62cb1925725254' },
    { name: 'joiner.onnx', bytes: 1_440_448, sha256: 'fd1d02f45c2ad3d6b67cc149811ad794ab4b020ed49a0a9e2790a8619d1cddd8' },
    { name: 'tokens.txt', bytes: 196, sha256: '17cc514451bcceac9c280068c71502f8448f99e9fb1456b8d0761651fd0392f2' },
    { name: 'LICENSE', bytes: 1070, sha256: 'f00de6715714c7a63d08639cdbfaa40224eefc407302614bd19f1a8b98c875aa' },
  ],
};

export const GIGAAM_LICENSE = { name: 'MIT', url: 'https://github.com/salute-developers/GigaAM/blob/main/LICENSE' } as const;

export const gigaamUnpackedBytes = (source: GigaamSource): number => source.files.reduce((sum, file) => sum + file.bytes, 0);

export interface GigaamStatus {
  ready: boolean;
  /** Файлы нужной длины, но модель раз за разом не загружается: чинится повторной загрузкой. */
  damaged?: boolean;
}

/** Что именно будет скачано: пользователь видит адрес, размер и лицензию до согласия. */
export interface GigaamPlan {
  status: GigaamStatus;
  url: string;
  bytes: number;
  unpackedBytes: number;
  license: string;
  licenseUrl: string;
  /** Идущая загрузка, кто бы её ни начал: окно могло открыться или вернуться на шаг уже после начала. */
  installing: GigaamProgress | null;
  /** Итог последней загрузки: кто в тот момент был на другом экране, увидит его здесь. */
  lastResult: { ok: boolean; error?: GigaamInstallError } | null;
}

export interface GigaamInstallRequest {
  /** Адрес, который пользователь видел и принял. */
  url?: string;
}

export type GigaamInstallError = 'not-consented' | 'busy' | 'download-failed' | 'checksum' | 'no-space' | 'cancelled' | 'unpack-failed';

export interface GigaamInstallResult {
  ok: boolean;
  error?: GigaamInstallError;
  status: GigaamStatus;
}

export interface GigaamProgress {
  step: 'download' | 'unpack';
  done: number;
  total: number;
}

export interface GigaamHotwords {
  /** Строка для движка: буквы через пробел, слова через «/». Пустая — словаря нет. */
  hotwords: string;
  /** Термины, которые этот движок применить не может: в его алфавите только строчная кириллица. */
  skipped: string[];
}

/** Короткие слова словарь не усиливает: они подходят почти к любому звуку. */
const MIN_HOTWORD_LETTERS = 3;

/** Термин из нескольких слов усиливается по словам: пробел нельзя записать в формате словаря sherpa-onnx. */
export function gigaamHotwords(terms: readonly string[]): GigaamHotwords {
  const words = new Set<string>();
  const skipped: string[] = [];
  for (const term of terms) {
    const parts = term.toLowerCase().replaceAll('ё', 'е').split(/[\s-]+/).filter(Boolean);
    if (parts.length === 0) continue;
    if (parts.some((part) => !/^[а-я]+$/.test(part))) {
      skipped.push(term);
      continue;
    }
    const usable = parts.filter((part) => part.length >= MIN_HOTWORD_LETTERS);
    if (usable.length === 0) skipped.push(term);
    usable.forEach((part) => words.add(part));
  }
  return { hotwords: [...words].map((word) => [...word].join(' ')).join('/'), skipped };
}
