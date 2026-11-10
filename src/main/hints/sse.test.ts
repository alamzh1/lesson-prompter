import { describe, expect, it } from 'vitest';
import { SseParser } from './sse';

describe('SseParser', () => {
  it('разбирает событие с именем и данными', () => {
    expect(new SseParser().feed('event: ping\ndata: {"a":1}\n\n')).toEqual([{ event: 'ping', data: '{"a":1}' }]);
  });

  it('событие без имени — message; значение без пробела после двоеточия тоже читается', () => {
    expect(new SseParser().feed('data:x\n\n')).toEqual([{ event: 'message', data: 'x' }]);
  });

  it('несколько строк data склеиваются переводом строки', () => {
    expect(new SseParser().feed('data: a\ndata: b\n\n')).toEqual([{ event: 'message', data: 'a\nb' }]);
  });

  it('комментарии и неизвестные поля пропускаются', () => {
    expect(new SseParser().feed(': keep-alive\nid: 7\nretry: 5\ndata: x\n\n')).toEqual([{ event: 'message', data: 'x' }]);
  });

  it('граница кусков проходит где угодно: результат тот же, что при целом потоке', () => {
    const stream = 'event: a\ndata: один\n\nevent: b\ndata: два\n\n';
    const whole = new SseParser().feed(stream);
    expect(whole).toHaveLength(2);
    for (let cut = 1; cut < stream.length; cut++) {
      const parser = new SseParser();
      expect([...parser.feed(stream.slice(0, cut)), ...parser.feed(stream.slice(cut))]).toEqual(whole);
    }
  });

  it('CRLF и CR считаются переводом строки, в том числе \\r на границе куска', () => {
    expect(new SseParser().feed('data: a\r\n\r\ndata: b\r\rdata: c\n\n')).toEqual([
      { event: 'message', data: 'a' },
      { event: 'message', data: 'b' },
      { event: 'message', data: 'c' },
    ]);
    const parser = new SseParser();
    expect(parser.feed('data: a\r')).toEqual([]);
    expect(parser.feed('\n\r')).toEqual([]);
    expect(parser.feed('\n')).toEqual([{ event: 'message', data: 'a' }]);
  });

  it('незаконченное событие в конце не выдаётся, BOM в начале не мешает', () => {
    expect(new SseParser().feed('﻿data: a\n\ndata: неполное\n')).toEqual([{ event: 'message', data: 'a' }]);
  });

  it('пустое событие без data не выдаётся, имя не утекает в следующее', () => {
    expect(new SseParser().feed('event: a\n\ndata: x\n\n')).toEqual([{ event: 'message', data: 'x' }]);
  });
});
