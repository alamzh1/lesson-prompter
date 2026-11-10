export const PACKAGE_TARGETS: { platform: string; arch: string }[];
export function sherpaPackageName(platform: string, arch: string): string;
export function sherpaNativeFiles(platform: string): string[];
export function sherpaUnpackedPaths(platform: string, arch: string): string[];
export function sherpaForeignPackages(platform: string, arch: string): string[];
