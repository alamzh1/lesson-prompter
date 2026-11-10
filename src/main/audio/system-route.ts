// Всё, что зависит от ОС в захвате звука, ветвится здесь: Windows на этой машине не запускается, логика проверяется юнит-тестом.

export type SystemRoute = 'screencapturekit' | 'loopback' | 'unsupported';

export function systemRoute(platform: string): SystemRoute {
  if (platform === 'darwin') return 'screencapturekit';
  if (platform === 'win32') return 'loopback';
  return 'unsupported';
}

/** Ответ setDisplayMediaRequestHandler на Windows: видео обязательно, само окно захвата его сразу выбрасывает. */
export function loopbackResponse<T>(sources: T[]): { video: T; audio: 'loopback' } | null {
  const screen = sources[0];
  return screen === undefined ? null : { video: screen, audio: 'loopback' };
}

/** Что разрешено сессии окна захвата. display-capture нужен только loopback: иначе getDisplayMedia получит отказ раньше обработчика. */
export function capturePermissions(platform: string): { allowRequest(permission: string, details: unknown): boolean; allowCheck(permission: string): boolean } {
  const loopback = systemRoute(platform) === 'loopback';
  return {
    allowRequest: (permission, details) => {
      if (permission === 'display-capture') return loopback;
      const types = (details as { mediaTypes?: string[] } | null)?.mediaTypes ?? [];
      return permission === 'media' && types.length > 0 && types.every((type) => type === 'audio');
    },
    allowCheck: (permission) => permission === 'media' || (loopback && permission === 'display-capture'),
  };
}

export type MicPlan = 'capture' | 'ask' | 'denied';

export function micPlan(platform: string, status: string): MicPlan {
  if (status === 'denied' || status === 'restricted') return 'denied';
  if (status === 'not-determined' && platform === 'darwin') return 'ask';
  return 'capture';
}
