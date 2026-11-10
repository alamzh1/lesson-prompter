import { session, type Session } from 'electron';

const LOCAL_SCHEMES = new Set(['file:', 'data:', 'blob:', 'devtools:']);

export interface SessionPermissions {
  allowRequest?(permission: string, details: unknown): boolean;
  allowCheck?(permission: string): boolean;
}

/**
 * Сессия окон работает без сети: любой внешний запрос отменяется, разрешения браузера не выдаются.
 * Запрос к Anthropic идёт из main своим fetch и через эту сессию не проходит; адрес зашит в anthropic-provider.
 * Единственное исключение из запрета — звук в отдельной сессии окна захвата.
 */
export function lockDownSession(ses: Session = session.defaultSession, permissions: SessionPermissions = {}): void {
  ses.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !LOCAL_SCHEMES.has(new URL(details.url).protocol) });
  });
  ses.setPermissionRequestHandler((_webContents, permission, callback, details) => callback(permissions.allowRequest?.(permission, details) ?? false));
  if (permissions.allowCheck) {
    const allow = permissions.allowCheck;
    ses.setPermissionCheckHandler((_webContents, permission) => allow(permission));
  }
}
