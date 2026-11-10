"""Запускает worker.py в отдельном процессе, снаружи меряет пиковую память дерева и нагрузку машины."""
import json, os, subprocess, sys, tempfile, threading, time
import psutil
HERE = os.path.dirname(os.path.abspath(__file__))

def run_job(job, prefix=None, timeout=None):
    """prefix — например ['taskpolicy','-c','background']."""
    with tempfile.TemporaryDirectory() as td:
        ji, jo = os.path.join(td, 'j.json'), os.path.join(td, 'o.json')
        json.dump(job, open(ji, 'w'), ensure_ascii=False)
        wall0, mono0 = time.time(), time.monotonic()
        load0 = os.getloadavg(); psutil.cpu_percent(None)
        p = subprocess.Popen((prefix or []) + [sys.executable, '-I', os.path.join(HERE, 'worker.py'), ji, jo], stderr=subprocess.PIPE)
        pp = psutil.Process(p.pid)
        peak = 0; sys_cpu = []; n = 0; rss_after_model = 0
        err = []
        th = threading.Thread(target=lambda: err.append(p.stderr.read())); th.start()
        while p.poll() is None:
            try:
                ps = [pp] + pp.children(recursive=True)
                r = 0
                for x in ps:
                    try: r += x.memory_info().rss
                    except psutil.Error: pass
                peak = max(peak, r)
            except psutil.Error:
                pass
            n += 1
            if n % 10 == 0: sys_cpu.append(psutil.cpu_percent(None))
            time.sleep(0.1)
            if timeout and time.monotonic() - mono0 > timeout:
                p.kill(); break
        th.join()
        drift = (time.time() - wall0) - (time.monotonic() - mono0)
        rec = {'job': {k: v for k, v in job.items()}, 'ok': p.returncode == 0, 'peak_rss_mb': round(peak / 1e6, 1),
               'loadavg_before': [round(x, 2) for x in load0], 'loadavg_after': [round(x, 2) for x in os.getloadavg()],
               'sys_cpu_pct_mean': round(sum(sys_cpu) / max(1, len(sys_cpu)), 1), 'sys_cpu_pct_max': max(sys_cpu or [0]),
               'sleep_drift_s': round(drift, 2), 'valid': abs(drift) < 3, 'started_at': time.strftime('%Y-%m-%dT%H:%M:%S', time.localtime(wall0))}
        if prefix: rec['prefix'] = prefix
        if p.returncode == 0:
            rec['result'] = json.load(open(jo))
            rec['child_max_rss_mb'] = round(rec['result'].pop('child_max_rss', 0) / 1e6, 1)
        else:
            rec['stderr'] = (err[0] if err else b'').decode('utf8', 'replace')[-1500:]
        return rec
