#!/usr/bin/env python3
"""Прогон своих записей: python -I run.py <папка> [--engines a,b] [--realtime] [--threads N] [--out файл]

В папке лежат пары запись.wav + запись.txt (любая частота и число каналов, переводится в 16 кГц моно).
Нарезка, нормализация и движки те же, что в замере. Звук никуда не уходит, временные файлы удаляются.
Движки по умолчанию: все, чьи модели скачаны. В результатах остаётся распознанный текст, поэтому файл с результатами
по умолчанию ложится в саму папку с записями."""
import argparse, glob, json, os, shutil, statistics, sys, tempfile, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np, soundfile as sf
import core, harness

def pct(a, q):
    return round(float(np.percentile(a, q)), 3) if len(a) else None

def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('folder'); ap.add_argument('--engines', default='')
    ap.add_argument('--threads', type=int, default=core.app_threads(), help='потоков на движок; по умолчанию как в приложении')
    ap.add_argument('--realtime', action='store_true', help='ещё и два потока в реальном времени: записи подаются по часам, это занимает столько же, сколько сами записи')
    ap.add_argument('--realtime-seconds', type=float, default=0, help='ограничить реальное время, секунд')
    ap.add_argument('--out', default='')
    a = ap.parse_args()
    folder = os.path.abspath(a.folder)
    wavs = sorted(glob.glob(os.path.join(folder, '*.wav')))
    pairs = [(w, w[:-4] + '.txt') for w in wavs if os.path.exists(w[:-4] + '.txt')]
    skipped = [w for w in wavs if not os.path.exists(w[:-4] + '.txt')]
    if not pairs:
        sys.exit(f'В {folder} нет пар .wav + .txt')
    for w in skipped:
        print('пропущен, нет .txt:', os.path.basename(w))
    avail = [n for n, s in core.SPEC.items() if os.path.exists(s.get('file') or s.get('dir'))]
    names = [e for e in a.engines.split(',') if e] or avail
    for e in names:
        if e not in avail:
            sys.exit(f'Движок {e} не найден. Есть: {", ".join(avail)}')
    td = tempfile.mkdtemp(prefix='stt-bench-')
    out = {'folder': folder, 'threads': a.threads, 'started_at': time.strftime('%Y-%m-%dT%H:%M:%S'), 'engines': {}}
    try:
        vad = core.Silero(); man = []
        for w, t in pairs:
            pcm = core.read_pcm16k(w)
            base = os.path.join(td, os.path.basename(w))
            sf.write(base, pcm, core.SR, subtype='PCM_16')
            ch = core.cut_chunks(vad.probs(pcm))
            json.dump(ch, open(base[:-4] + '.chunks.json', 'w'))
            man.append({'id': os.path.basename(w)[:-4], 'text': open(t, encoding='utf8').read(), 'wav': base, 'chunks': base[:-4] + '.chunks.json', 'dur': len(pcm) / core.SR, 'n_chunks': len(ch)})
        mp = os.path.join(td, 'manifest.json'); json.dump(man, open(mp, 'w'), ensure_ascii=False)
        total = sum(m['dur'] for m in man)
        print(f'Записей {len(man)}, {total/60:.1f} мин, без речи по детектору: {sum(1 for m in man if not m["n_chunks"])}; uptime: {os.getloadavg()[0]:.2f}')
        hdr = f'{"движок":22} {"WER%":>6} {"CER%":>6} {"RTF":>7} {"RAM МБ":>8}'
        if a.realtime: hdr += f' {"CPU% ядра":>10} {"до 1-го черн.":>13} {"итог p50":>9} {"итог p95":>9} {"RAM 2п":>7}'
        print(hdr)
        refs = [m['text'] for m in man]
        for e in names:
            r = harness.run_job(dict(mode='offline', engine=e, threads=a.threads, manifest=mp))
            if not r['ok']:
                print(f'{e:22} ОШИБКА: {r.get("stderr","")[-200:]}'); out['engines'][e] = {'error': r.get('stderr')}; continue
            res = r['result']
            sc = core.score(refs, [x['hyp'] for x in res['items']])
            row = {'score': sc, 'rtf': res['rtf_audio'], 'peak_rss_mb': r['peak_rss_mb'], 'load_s': res['load_s'], 'valid': r['valid'], 'loadavg': r['loadavg_before'], 'items': res['items']}
            line = f'{e:22} {sc["wer"]:6.2f} {sc["cer"]:6.2f} {res["rtf_audio"]:7.3f} {r["peak_rss_mb"]:8.0f}'
            if a.realtime:
                st = [{'wav': man[i % len(man)]['wav'], 'chunks': man[i % len(man)]['chunks'], 'name': str(i)} for i in range(2)]
                job = dict(mode='rt', engine=e, threads=a.threads, streams=st, deadline_s=max(m['dur'] for m in man[:2]) * 2 + 60)
                if a.realtime_seconds: job['max_s'] = a.realtime_seconds; job['deadline_s'] = a.realtime_seconds * 2 + 60
                q = harness.run_job(job)
                if q['ok']:
                    ch = [c for s in q['result']['streams'] for c in s]
                    fp = [c['first_partial_after_start'] for c in ch if c.get('first_partial_after_start') is not None]
                    fe = [c['final_after_end'] for c in ch]
                    row['realtime'] = {'cpu_pct_core': q['result']['cpu_pct_core'], 'peak_rss_mb': q['peak_rss_mb'], 'first_partial_p50': pct(fp, 50), 'final_after_end_p50': pct(fe, 50), 'final_after_end_p95': pct(fe, 95), 'chunks': len(ch), 'dropped': sum((m or {}).get('dropped_after_deadline', 0) for m in q['result']['metas']), 'valid': q['valid']}
                    R = row['realtime']
                    line += f' {R["cpu_pct_core"]:10.1f} {str(R["first_partial_p50"]):>13} {str(R["final_after_end_p50"]):>9} {str(R["final_after_end_p95"]):>9} {R["peak_rss_mb"]:7.0f}'
                else:
                    line += ' реальное время: ошибка ' + q.get('stderr', '')[-120:]
            out['engines'][e] = row; print(line, flush=True)
        path = a.out or os.path.join(folder, 'stt-bench-results.json')
        json.dump(out, open(path, 'w'), ensure_ascii=False, indent=1)
        print('Результаты:', path)
    finally:
        shutil.rmtree(td, ignore_errors=True)

if __name__ == '__main__':
    main()
