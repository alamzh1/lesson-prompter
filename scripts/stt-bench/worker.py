"""Один замер в отдельном процессе. Вход — JSON задания, выход — JSON в файл. Память снаружи меряет harness.py."""
import json, os, queue, resource, sys, threading, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
import core
from core import Engine, chunk_pcm, BLOCK_FRAMES, FRAME_S

def rusage():
    a = resource.getrusage(resource.RUSAGE_SELF); b = resource.getrusage(resource.RUSAGE_CHILDREN)
    return a.ru_utime + a.ru_stime + b.ru_utime + b.ru_stime

def child_max_rss():
    return resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss  # байты на macOS

def blocks(chunk):
    em = chunk['emit']
    for i in range(0, len(em), BLOCK_FRAMES):
        part = em[i:i + BLOCK_FRAMES]
        yield [j for j, _ in part], part[-1][1]

def proc_stream_offline(eng, st, pcm, chunk):
    out = None
    for idx, _ in blocks(chunk):
        st.accept(np.concatenate([pcm[j * core.FRAME:(j + 1) * core.FRAME] for j in idx]))
        st.partial()
    return st.finish()

def offline(job, eng):
    """Как можно быстрее, один звуковой поток: для WER и RTF."""
    items = json.load(open(job['manifest']))
    res = []; total_proc = 0.0; total_chunk_s = 0.0; total_audio = 0.0
    st = eng.stream() if eng.kind == 'stream' else None
    c0 = rusage(); w0 = time.monotonic()
    for it in items[: job.get('limit') or None]:
        pcm = core.read_pcm16k(it['wav'])
        chunks = json.load(open(it['chunks']))
        texts = []; p = 0.0
        for ch in chunks:
            t = time.perf_counter()
            if eng.kind == 'stream':
                texts.append(proc_stream_offline(eng, st, pcm, ch))
            else:
                x = chunk_pcm(pcm, ch)
                if len(x) >= core.MIN_CHUNK_S * core.SR:
                    texts.append(eng.transcribe(x))
            p += time.perf_counter() - t
            total_chunk_s += len(ch['emit']) * FRAME_S
        total_proc += p; total_audio += len(pcm) / core.SR
        res.append({'id': it['id'], 'hyp': ' '.join(x for x in texts if x), 'proc_s': round(p, 4), 'dur_s': round(len(pcm) / core.SR, 3), 'n_chunks': len(chunks)})
    w = time.monotonic() - w0
    return {'items': res, 'wall_s': round(w, 2), 'proc_s': round(total_proc, 3), 'audio_s': round(total_audio, 2), 'chunk_audio_s': round(total_chunk_s, 2),
            'rtf_audio': round(total_proc / total_audio, 4), 'rtf_chunk': round(total_proc / max(total_chunk_s, 1e-6), 4),
            'cpu_s': round(rusage() - c0, 2)}


def rt_stream(eng, pcm, chunks, t0, rec, pseudo=None):
    st = core.PseudoStream(eng, pseudo) if pseudo else eng.stream()
    for chi, ch in enumerate(chunks):
        first = None; last_change = None; last_txt = ''; proc = 0.0; maxlag = 0.0
        for idx, at in blocks(ch):
            d = t0 + at - time.monotonic()
            if d > 0: time.sleep(d)
            t = time.perf_counter()
            st.accept(np.concatenate([pcm[j * core.FRAME:(j + 1) * core.FRAME] for j in idx]))
            txt = st.partial()
            proc += time.perf_counter() - t
            now = time.monotonic() - t0
            maxlag = max(maxlag, now - at)
            if txt and first is None: first = now
            if txt != last_txt: last_change = now; last_txt = txt
        d = t0 + ch['ready'] - time.monotonic()
        if d > 0: time.sleep(d)
        t = time.perf_counter(); txt = st.finish(); proc += time.perf_counter() - t
        now = time.monotonic() - t0
        rec.append({'chunk': chi, 'speech_start': ch['speech_start'], 'speech_end': ch['speech_end'], 'ready': ch['ready'], 'audio_s': len(ch['emit']) * FRAME_S,
                    'first_partial_after_start': None if first is None else round(first - ch['speech_start'], 3),
                    'last_partial_change_after_end': None if last_change is None else round(last_change - ch['speech_end'], 3),
                    'final_after_end': round(now - ch['speech_end'], 3), 'proc_s': round(proc, 4), 'max_lag_s': round(maxlag, 3), 'text': txt})


def rt_batch(eng, pcm, chunks, t0, rec, deadline=None):
    q = queue.Queue(); maxq = [0]; dropped = [0]
    def work():
        while True:
            it = q.get()
            if it is None: return
            chi, ch = it
            # Движок не успевает: очередь не дожидаемся бесконечно, остаток считаем непрочитанным.
            if deadline and time.monotonic() - t0 > deadline:
                dropped[0] += 1
                continue
            x = chunk_pcm(pcm, ch)
            if len(x) < core.MIN_CHUNK_S * core.SR:
                continue
            start = time.monotonic() - t0
            t = time.perf_counter(); txt = eng.transcribe(x); p = time.perf_counter() - t
            now = time.monotonic() - t0
            rec.append({'chunk': chi, 'speech_start': ch['speech_start'], 'speech_end': ch['speech_end'], 'ready': ch['ready'], 'audio_s': len(ch['emit']) * FRAME_S,
                        'queue_wait_s': round(start - ch['ready'], 3), 'final_after_end': round(now - ch['speech_end'], 3), 'final_after_start': round(now - ch['speech_start'], 3),
                        'proc_s': round(p, 4), 'text': txt})
    th = threading.Thread(target=work); th.start()
    for chi, ch in enumerate(chunks):
        d = t0 + ch['ready'] - time.monotonic()
        if d > 0: time.sleep(d)
        q.put((chi, ch)); maxq[0] = max(maxq[0], q.qsize())
    q.put(None); th.join()
    rec_meta = {'max_queue': maxq[0], 'dropped_after_deadline': dropped[0]}
    return rec_meta


def realtime(job, eng):
    """Два потока в реальном времени: кадры приходят по часам, как с микрофона и системного звука."""
    streams = []
    for s in job['streams']:
        ch = json.load(open(s['chunks']))
        if job.get('max_s'):
            ch = [c for c in ch if c['ready'] <= job['max_s']]
        streams.append((core.read_pcm16k(s['wav']), ch))
    recs = [[] for _ in streams]; metas = [None] * len(streams)
    time.sleep(0.5)
    c0 = rusage(); w0 = time.monotonic(); t0 = w0 + 0.2
    ths = []
    def run(i):
        pcm, chunks = streams[i]
        if eng.kind == 'stream' or job.get('pseudo_partial_s'):
            rt_stream(eng, pcm, chunks, t0, recs[i], job.get('pseudo_partial_s'))
        else:
            metas[i] = rt_batch(eng, pcm, chunks, t0, recs[i], job.get('deadline_s'))
    for i in range(len(streams)):
        t = threading.Thread(target=run, args=(i,)); t.start(); ths.append(t)
    for t in ths: t.join()
    wall = time.monotonic() - w0
    cpu = rusage() - c0
    audio = sum(len(p) / core.SR for p, _ in streams)
    if job.get('max_s'): audio = min(audio, job['max_s'] * len(streams))
    return {'streams': recs, 'metas': metas, 'wall_s': round(wall, 2), 'cpu_s': round(cpu, 2), 'cpu_pct_core': round(cpu / wall * 100, 1),
            'audio_s_total': round(audio, 2), 'timeline_s': [round(len(p) / core.SR, 2) for p, _ in streams]}


def main():
    job = json.load(open(sys.argv[1]))
    t = time.perf_counter()
    eng = Engine(job['engine'], job['threads'])
    load = time.perf_counter() - t
    if job['mode'] == 'offline':
        res = offline(job, eng)
    else:
        res = realtime(job, eng)
    res['load_s'] = round(load, 3); res['child_max_rss'] = child_max_rss()
    json.dump(res, open(sys.argv[2], 'w'), ensure_ascii=False)

if __name__ == '__main__':
    main()
