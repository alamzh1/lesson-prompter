import { describe, expect, it } from 'vitest';
import { plainTextToHtml } from './notes-format';

describe('plainTextToHtml', () => {
  it('разметка показывается как текст, HTML экранируется', () => {
    expect(plainTextToHtml('# **a** <b onclick="x">&')).toBe('<p data-line="0"># **a** &lt;b onclick=&quot;x&quot;&gt;&amp;</p>');
  });

  it('пустые строки разделяют, номер строки идёт по файлу', () => {
    expect(plainTextToHtml('раз\n\nдва')).toBe('<p data-line="0">раз</p><p data-line="2">два</p>');
    expect(plainTextToHtml('раз\r\nдва')).toBe('<p data-line="0">раз</p><p data-line="1">два</p>');
  });

  it('строки с маркером — пункты плана: тире снимается, номер остаётся', () => {
    expect(plainTextToHtml('План\n- один\n* два\n3) три\nконец')).toBe(
      '<p data-line="0">План</p><ul class="plain-list"><li data-line="1">один</li><li data-line="2">два</li><li data-line="3">3) три</li></ul><p data-line="4">конец</p>',
    );
  });

  it('пустой текст — пусто', () => {
    expect(plainTextToHtml('')).toBe('');
  });
});
