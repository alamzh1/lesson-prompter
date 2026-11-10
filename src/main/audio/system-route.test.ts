import { describe, expect, it } from 'vitest';
import { captureErrorCode } from '../../shared/audio';
import { capturePermissions, loopbackResponse, micPlan, systemRoute } from './system-route';

describe('откуда брать системный звук', () => {
  it('macOS — ScreenCaptureKit, Windows — loopback, остальное не поддерживается', () => {
    expect(systemRoute('darwin')).toBe('screencapturekit');
    expect(systemRoute('win32')).toBe('loopback');
    expect(systemRoute('linux')).toBe('unsupported');
  });
});

describe('что разрешено сессии окна захвата', () => {
  const audio = { mediaTypes: ['audio'] };
  it('при loopback разрешён display-capture: без него WASAPI loopback не запустится', () => {
    const allowed = capturePermissions('win32');
    expect(allowed.allowRequest('display-capture', {})).toBe(true);
    expect(allowed.allowCheck('display-capture')).toBe(true);
  });
  it('вне loopback display-capture запрещён', () => {
    for (const platform of ['darwin', 'linux']) {
      const allowed = capturePermissions(platform);
      expect(allowed.allowRequest('display-capture', {})).toBe(false);
      expect(allowed.allowCheck('display-capture')).toBe(false);
    }
  });
  it('на всех платформах media только со звуком; камера и всё прочее запрещены', () => {
    for (const platform of ['darwin', 'win32', 'linux']) {
      const allowed = capturePermissions(platform);
      expect(allowed.allowRequest('media', audio)).toBe(true);
      expect(allowed.allowCheck('media')).toBe(true);
      expect(allowed.allowRequest('media', { mediaTypes: ['audio', 'video'] })).toBe(false);
      expect(allowed.allowRequest('media', {})).toBe(false);
      expect(allowed.allowRequest('geolocation', audio)).toBe(false);
      expect(allowed.allowCheck('geolocation')).toBe(false);
    }
  });
});

describe('Windows: ответ на запрос getDisplayMedia', () => {
  it('первый экран и audio: loopback', () => {
    const screen = { id: 'screen:0:0' };
    expect(loopbackResponse([screen, { id: 'screen:1:0' }])).toEqual({ video: screen, audio: 'loopback' });
  });
  it('экранов нет — отказ, а не исключение', () => {
    expect(loopbackResponse([])).toBeNull();
  });
});

describe('разрешение на микрофон', () => {
  it('macOS: не спрашивали — спросить, запрет — не трогать устройство', () => {
    expect(micPlan('darwin', 'not-determined')).toBe('ask');
    expect(micPlan('darwin', 'granted')).toBe('capture');
    expect(micPlan('darwin', 'denied')).toBe('denied');
    expect(micPlan('darwin', 'restricted')).toBe('denied');
  });
  it('Windows: запрета в настройках нет — пробуем; системного запроса не бывает', () => {
    expect(micPlan('win32', 'not-determined')).toBe('capture');
    expect(micPlan('win32', 'granted')).toBe('capture');
    expect(micPlan('win32', 'denied')).toBe('denied');
  });
});

describe('коды отказа захвата', () => {
  it('микрофон: запрет, нет устройства, прочее', () => {
    expect(captureErrorCode('teacher', 'device', 'NotAllowedError')).toBe('mic-denied');
    expect(captureErrorCode('teacher', 'device', 'OverconstrainedError')).toBe('mic-missing');
    expect(captureErrorCode('teacher', 'device', 'NotFoundError')).toBe('mic-missing');
    expect(captureErrorCode('teacher', 'device', 'NotReadableError')).toBe('mic-failed');
  });
  it('loopback и устройство ученика не называются ошибкой микрофона', () => {
    expect(captureErrorCode('student', 'loopback', 'NotAllowedError')).toBe('screen-denied');
    expect(captureErrorCode('student', 'loopback', 'AbortError')).toBe('system-failed');
    expect(captureErrorCode('student', 'device', 'NotFoundError')).toBe('system-failed');
  });
});
