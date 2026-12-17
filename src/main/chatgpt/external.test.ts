import { describe, expect, it } from 'vitest';
import { createExternalOpener, externalUrlAllowed, resolveAuthBase } from './external';

const AUTH = 'https://auth.openai.com';
const authorize = `${AUTH}/api/accounts/authorize?client_id=dynamic_agent_client&state=s`;

describe('что main открывает в системном браузере', () => {
  it('только страницу входа на хосте auth и ровно страницу лимитов ChatGPT', () => {
    expect(externalUrlAllowed(authorize, AUTH)).toBe(true);
    expect(externalUrlAllowed('https://chatgpt.com/settings/usage', AUTH)).toBe(true);
    for (const bad of [
      'https://evil.example/api/accounts/authorize',
      'http://auth.openai.com/api/accounts/authorize',
      'https://auth.openai.com.evil.example/api/accounts/authorize',
      'https://auth.openai.com/api/accounts/oauth/token',
      'https://user@auth.openai.com/api/accounts/authorize',
      'https://chatgpt.com/settings/usage?x=1',
      'https://chatgpt.com/',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'не адрес',
    ]) {
      expect(externalUrlAllowed(bad, AUTH), bad).toBe(false);
    }
  });

  it('opener не зовёт браузер для чужого адреса и бросает', async () => {
    const opened: string[] = [];
    const open = createExternalOpener(async (url) => {
      opened.push(url);
    }, AUTH);
    await open(authorize);
    await expect(open('https://evil.example/')).rejects.toThrow();
    expect(opened).toEqual([authorize]);
  });

  it('подставной адрес входа — только при LP_E2E=1, не в упаковке и только 127.0.0.1', () => {
    const fake = 'http://127.0.0.1:5555';
    expect(resolveAuthBase({}, false)).toBe(AUTH);
    expect(resolveAuthBase({ LP_E2E: '1', LP_OPENAI_AUTH_BASE: fake }, false)).toBe(fake);
    expect(resolveAuthBase({ LP_E2E: '1', LP_OPENAI_AUTH_BASE: fake }, true)).toBe(AUTH);
    expect(resolveAuthBase({ LP_OPENAI_AUTH_BASE: fake }, false)).toBe(AUTH);
    expect(resolveAuthBase({ LP_E2E: '1', LP_OPENAI_AUTH_BASE: 'https://evil.example' }, false)).toBe(AUTH);
    expect(resolveAuthBase({ LP_E2E: '1', LP_OPENAI_AUTH_BASE: 'мусор' }, false)).toBe(AUTH);
    // С подставным адресом браузер открывается только на нём.
    expect(externalUrlAllowed(`${fake}/api/accounts/authorize?x=1`, fake)).toBe(true);
    expect(externalUrlAllowed(authorize, fake)).toBe(false);
  });
});
