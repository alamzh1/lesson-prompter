/** Шов включается только при LP_E2E=1 и никогда в упакованном приложении. */
export function seamEnabled(env: Record<string, string | undefined>, isPackaged: boolean): boolean {
  return env.LP_E2E === '1' && !isPackaged;
}

/** Нагрузочный режим живёт только вместе со швом: приложение ведёт прогон само, без инспектора Playwright. */
export function loadRunEnabled(env: Record<string, string | undefined>, isPackaged: boolean): boolean {
  return seamEnabled(env, isPackaged) && env.LP_LOAD === '1';
}
