"""Общая часть замера: нормализация, метрики, нарезка как в приложении, движки."""
import json, os, re, subprocess, struct, time, unicodedata
import numpy as np
import soundfile as sf

# Модели и данные в репозитории не лежат. STT_BENCH_HOME — папка, где они есть: models/, build/ (см. docs/stt-benchmark.md).
BENCH = os.environ.get('STT_BENCH_HOME') or os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODELS = os.path.join(BENCH, 'models')
SR = 16000
FRAME = 512               # src/shared/audio.ts: FRAME_SAMPLES
FRAME_S = FRAME / SR
# src/main/audio/vad.ts, audio-service.ts, stt-service.ts, batch-provider.ts
VAD_THR, VAD_NEG, VAD_HANG = 0.5, 0.35, 10
PREROLL = 3
FLUSH_S = 0.3
MAX_CHUNK_S = 25.0
MIN_CHUNK_S = 0.4
BLOCK_FRAMES = 3          # потоковым движкам кадры идут блоками по 96 мс


# ---------- нормализация ----------
_digit = re.compile(r'\d+(?:[.,]\d+)?')

def _num(m):
    from num2words import num2words
    s = m.group(0)
    try:
        if ',' in s or '.' in s:
            a, b = re.split('[.,]', s)
            return num2words(int(a), lang='ru') + ' ' + num2words(int(b), lang='ru')
        return num2words(int(s), lang='ru')
    except Exception:
        return s

def normalize(text):
    """Нижний регистр, ё→е, числа цифрами → слова (именительный падеж), знаки → пробел."""
    t = unicodedata.normalize('NFC', text).lower().replace('ё', 'е')
    t = t.replace('%', ' процентов ').replace('№', ' номер ')
    t = _digit.sub(lambda m: ' ' + _num(m) + ' ', t)
    t = re.sub(r"[^\w\s]|_", ' ', t)
    return re.sub(r'\s+', ' ', t).strip()


def score(refs, hyps):
    """Микро-WER/CER по всему набору и 95% бутстрап-интервал по фразам (сид 7)."""
    import jiwer
    pairs = [(normalize(r), normalize(h)) for r, h in zip(refs, hyps)]
    pairs = [(r, h) for r, h in pairs if r]
    per = []
    S = D = I = H = 0
    for r, h in pairs:
        o = jiwer.process_words(r, h if h else ' ') if h else None
        if o is None:
            n = len(r.split()); per.append((n, n, len(r), len(r))); D += n; continue
        c = jiwer.process_characters(r, h)
        S += o.substitutions; D += o.deletions; I += o.insertions; H += o.hits
        e = o.substitutions + o.deletions + o.insertions
        ce = c.substitutions + c.deletions + c.insertions
        per.append((e, len(r.split()), ce, len(r)))
    a = np.array(per, dtype=float)
    wer = a[:, 0].sum() / a[:, 1].sum()
    cer = a[:, 2].sum() / a[:, 3].sum()
    rng = np.random.default_rng(7)
    idx = rng.integers(0, len(a), size=(1000, len(a)))
    w = a[idx, 0].sum(1) / a[idx, 1].sum(1)
    return {'wer': round(float(wer) * 100, 2), 'cer': round(float(cer) * 100, 2),
            'wer_ci95': [round(float(np.percentile(w, 2.5)) * 100, 2), round(float(np.percentile(w, 97.5)) * 100, 2)],
            'sub': S, 'del': D, 'ins': I, 'ref_words': int(a[:, 1].sum()), 'n': len(a),
            'empty_hyp': sum(1 for _, h in pairs if not h)}


# ---------- звук ----------
def read_pcm16k(path):
    """int16, 16 кГц, моно. Если формат другой, переводит через ffmpeg (на диск не пишет)."""
    info = sf.info(path)
    if info.samplerate == SR and info.channels == 1:
        # Через float: libsndfile без масштабирования отдаёт нули при чтении float-WAV как int16.
        x = sf.read(path, dtype='float64')[0]
        return np.clip(np.round(x * 32768), -32768, 32767).astype(np.int16)
    out = subprocess.run(['ffmpeg', '-v', 'error', '-i', path, '-ar', str(SR), '-ac', '1', '-f', 's16le', '-'], stdout=subprocess.PIPE, check=True).stdout
    return np.frombuffer(out, dtype=np.int16)

def wav_bytes(pcm):
    d = pcm.astype('<i2').tobytes()
    return b'RIFF' + struct.pack('<I', 36 + len(d)) + b'WAVEfmt ' + struct.pack('<IHHIIHH', 16, 1, 1, SR, SR * 2, 2, 16) + b'data' + struct.pack('<I', len(d)) + d


# ---------- детектор и нарезка как в приложении ----------
class Silero:
    def __init__(self, path=None):
        import onnxruntime as ort
        o = ort.SessionOptions(); o.intra_op_num_threads = 1; o.inter_op_num_threads = 1
        self.s = ort.InferenceSession(path or os.path.join(MODELS, 'silero', 'silero_vad.onnx'), o, providers=['CPUExecutionProvider'])

    def probs(self, pcm):
        state = np.zeros((2, 1, 128), dtype=np.float32)
        ctx = np.zeros(64, dtype=np.float32)
        sr = np.array(SR, dtype=np.int64)
        out = []
        for i in range(len(pcm) // FRAME):
            f = pcm[i * FRAME:(i + 1) * FRAME].astype(np.float32) / 32768
            w = np.concatenate([ctx, f]); ctx = w[-64:]
            p, state = self.s.run(None, {'input': w[None, :], 'state': state, 'sr': sr})
            out.append(float(p[0][0] if p.ndim == 2 else p[0]))
        return out


def cut_chunks(probs):
    """Повторяет цепочку приложения: гистерезис vad.ts → предкадры audio-service.ts → flush через 300 мс и предел 25 с batch-provider.ts.
    Возвращает чанки: emit — [(кадр, момент готовности кадра)], speech_start/speech_end/ready — секунды от начала записи."""
    speaking, silent = False, 0
    pre, chunks, cur = [], [], None
    last_emit = None
    def close(ready):
        nonlocal cur
        if cur:
            cur['ready'] = ready; chunks.append(cur); cur = None
    for i, p in enumerate(probs):
        avail = (i + 1) * FRAME_S
        if p >= VAD_THR:
            speaking, silent = True, 0
        elif speaking and p < VAD_NEG:
            silent += 1
            if silent > VAD_HANG:
                speaking, silent = False, 0
        if cur and last_emit is not None and avail - last_emit >= FLUSH_S:
            close(last_emit + FLUSH_S)
        if not speaking:
            pre.append(i)
            if len(pre) > PREROLL:
                pre.pop(0)
            continue
        for j in pre + [i]:
            if cur is None:
                cur = {'emit': [], 'speech_start': avail - FRAME_S, 'speech_end': avail}
            cur['emit'].append((j, avail))
            if p >= VAD_NEG and j == i:
                cur['speech_end'] = avail
            last_emit = avail
            if len(cur['emit']) * FRAME_S >= MAX_CHUNK_S:
                close(avail)
        pre = []
    if cur:
        close(last_emit + FLUSH_S)
    return chunks


def chunk_pcm(pcm, chunk):
    return np.concatenate([pcm[j * FRAME:(j + 1) * FRAME] for j, _ in chunk['emit']])


# ---------- движки ----------
def app_threads(cpus=None):
    """Формула из whisper.ts: max(2, min(8, cpus-2))."""
    return max(2, min(8, (cpus or os.cpu_count()) - 2))

_d = lambda *a: os.path.join(MODELS, *a)
SPEC = {
    'vosk-small': dict(kind='stream', lib='vosk', dir=_d('vosk-small', 'vosk-model-small-ru-0.22')),
    'vosk-large': dict(kind='stream', lib='vosk', dir=_d('vosk-large', 'vosk-model-ru-0.42')),
    'zipformer-small-ru': dict(kind='stream', lib='zipformer', dir=_d('zipformer-small-ru', 'sherpa-onnx-streaming-zipformer-small-ru-vosk-2025-08-16')),
    'gigaam-v3-ctc': dict(kind='batch', lib='giga-ctc', dir=_d('gigaam-ctc', 'sherpa-onnx-nemo-ctc-giga-am-v3-russian-2025-12-16')),
    'gigaam-v3-rnnt': dict(kind='batch', lib='giga-rnnt', dir=_d('gigaam-rnnt', 'sherpa-onnx-nemo-transducer-giga-am-v3-russian-2025-12-16')),
    'whisper-base-q5': dict(kind='batch', lib='whisper', file=_d('whisper', 'ggml-base-q5_1.bin')),
    'whisper-small-q5': dict(kind='batch', lib='whisper', file=_d('whisper', 'ggml-small-q5_1.bin')),
    'whisper-turbo-q5': dict(kind='batch', lib='whisper', file=_d('whisper', 'ggml-large-v3-turbo-q5_0.bin')),
}
WHISPER_CLI = os.path.join(BENCH, 'build', 'whisper-cli')


def model_size(name):
    s = SPEC[name]
    if 'file' in s:
        return os.path.getsize(s['file'])
    return sum(os.path.getsize(os.path.join(r, f)) for r, _, fs in os.walk(s['dir']) for f in fs
               if f.endswith(('.onnx', 'tokens.txt')) or s['lib'] == 'vosk')


class VoskStream:
    def __init__(self, model):
        import vosk
        self.rec = vosk.KaldiRecognizer(model, SR)
        self.acc = ''
    def accept(self, pcm):
        if self.rec.AcceptWaveform(pcm.astype('<i2').tobytes()):
            self.acc += ' ' + json.loads(self.rec.Result()).get('text', '')
    def partial(self):
        return (self.acc + ' ' + json.loads(self.rec.PartialResult()).get('partial', '')).strip()
    def finish(self):
        t = (self.acc + ' ' + json.loads(self.rec.FinalResult()).get('text', '')).strip()
        self.rec.Reset(); self.acc = ''
        return t


class ZipStream:
    def __init__(self, rec):
        self.r = rec; self.s = rec.create_stream()
    def _dec(self):
        while self.r.is_ready(self.s):
            self.r.decode_stream(self.s)
    def accept(self, pcm):
        self.s.accept_waveform(SR, pcm.astype(np.float32) / 32768); self._dec()
    def partial(self):
        return self.r.get_result(self.s).strip()
    def finish(self):
        self.s.accept_waveform(SR, np.zeros(int(0.66 * SR), dtype=np.float32))  # хвост, как в примерах sherpa-onnx
        self.s.input_finished(); self._dec()
        t = self.r.get_result(self.s).strip()
        self.s = self.r.create_stream()
        return t


class PseudoStream:
    """Псевдопоток для непотокового движка: каждые step секунд заново распознаёт накопленную фразу."""
    def __init__(self, eng, step):
        self.e, self.step = eng, step; self.parts = []; self.n = 0; self.last = 0; self.txt = ''
    def accept(self, pcm):
        self.parts.append(pcm); self.n += len(pcm)
    def partial(self):
        if self.n - self.last >= self.step * SR:
            self.txt = self.e.transcribe(np.concatenate(self.parts)); self.last = self.n
        return self.txt
    def finish(self):
        t = self.e.transcribe(np.concatenate(self.parts)) if self.parts else ''
        self.parts = []; self.n = 0; self.last = 0; self.txt = ''
        return t


def clean_whisper(out):
    """cleanWhisperOutput из whisper.ts."""
    lines = [l.strip() for l in out.split('\n')]
    return ' '.join(l for l in lines if l and not re.match(r'^[\[(].*[\])]$', l))


class Engine:
    def __init__(self, name, threads, language='ru'):
        self.name, self.threads, self.language = name, threads, language
        s = SPEC[name]; self.kind = s['kind']; self.lib = s['lib']; self.s = s
        lib = s['lib']
        if lib == 'vosk':
            import vosk
            vosk.SetLogLevel(-1)
            self.model = vosk.Model(s['dir'])
        elif lib == 'zipformer':
            import sherpa_onnx as so
            d = s['dir']
            self.rec = so.OnlineRecognizer.from_transducer(tokens=d + '/tokens.txt', encoder=d + '/encoder.onnx', decoder=d + '/decoder.onnx', joiner=d + '/joiner.onnx', num_threads=threads, sample_rate=SR, feature_dim=80, decoding_method='greedy_search', provider='cpu')
        elif lib == 'giga-ctc':
            import sherpa_onnx as so
            d = s['dir']
            self.rec = so.OfflineRecognizer.from_nemo_ctc(model=d + '/model.int8.onnx', tokens=d + '/tokens.txt', num_threads=threads, sample_rate=SR, feature_dim=64, decoding_method='greedy_search', provider='cpu')
        elif lib == 'giga-rnnt':
            import sherpa_onnx as so
            d = s['dir']
            self.rec = so.OfflineRecognizer.from_transducer(encoder=d + '/encoder.int8.onnx', decoder=d + '/decoder.onnx', joiner=d + '/joiner.onnx', tokens=d + '/tokens.txt', num_threads=threads, sample_rate=SR, feature_dim=64, decoding_method='greedy_search', model_type='nemo_transducer', provider='cpu')

    def stream(self):
        return VoskStream(self.model) if self.lib == 'vosk' else ZipStream(self.rec)

    def transcribe(self, pcm):
        if self.lib == 'whisper':
            # Аргументы как whisperArgs в whisper.ts: процесс на каждый чанк, звук через stdin, текст через stdout.
            args = [WHISPER_CLI, '-m', self.s['file'], '-f', '-', '-l', self.language, '-nt', '-np', '-otxt', '-of', '-', '-t', str(self.threads)]
            r = subprocess.run(args, input=wav_bytes(pcm), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=600)
            if r.returncode:
                raise RuntimeError('whisper-cli exit %d' % r.returncode)
            return clean_whisper(r.stdout.decode('utf8', 'replace'))
        st = self.rec.create_stream()
        st.accept_waveform(SR, pcm.astype(np.float32) / 32768)
        self.rec.decode_stream(st)
        return st.result.text.strip()
