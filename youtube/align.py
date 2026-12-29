#!/usr/bin/env python3
"""يطابق فقرات التفسير مع صوت الدرس بالاستماع الآلي (faster-whisper)، فيُخرج بداية كل فقرة ووقت كل كلمة فيها.
التوقيتات المحفوظة في التطبيق نقرات متتالية، وإن فاتت نقرة تأخرت تسمية كل ما بعدها؛ لذلك لا نعتمد على تسمياتها.

  python3 align.py dump.json align.json [--model tiny]
"""
import sys, json, re, subprocess, difflib
import numpy as np

def norm(w):
    w = re.sub(r'[\u064B-\u065F\u0670\u06D6-\u06ED\u0640]', '', w)
    w = re.sub(r'[أإآٱ]', 'ا', w).replace('ى', 'ي').replace('ة', 'ه').replace('ؤ', 'و').replace('ئ', 'ي')
    return re.sub(r'[^\u0621-\u064A]', '', w)

def main():
    src, out = sys.argv[1], sys.argv[2]
    model = sys.argv[sys.argv.index('--model') + 1] if '--model' in sys.argv else 'tiny'
    d = json.load(open(src))
    pcm = subprocess.run(['ffmpeg', '-v', 'error', '-i', d['audio'], '-ar', '16000', '-ac', '1', '-f', 's16le', '-'],
                         capture_output=True, check=True).stdout
    audio = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768
    from faster_whisper import WhisperModel
    m = WhisperModel(model, device='cpu', compute_type='int8', cpu_threads=int(__import__('os').environ.get('ASR_THREADS', '2')))
    # على مقاطع من 4 دقائق: الدرس الطويل دفعة واحدة يستهلك ذاكرة أكثر مما في الخادم
    hyp, CH = [], 240 * 16000
    for o in range(0, len(audio), CH):
        segs, _ = m.transcribe(audio[o:o + CH], language='ar', word_timestamps=True, condition_on_previous_text=False)
        hyp += [(x.start + o / 16000, norm(x.word)) for s in segs for x in s.words]
    hyp = [(t, w) for t, w in hyp if w]

    ref = []                                  # (فقرة، ترتيب الكلمة فيها، الكلمة)
    counts = []
    for i, p in enumerate(d['paras']):
        ws = p.split(); counts.append(len(ws))
        if not re.sub(r'﴿[^﴾]*﴾', '', p).strip(' *.،:'): continue      # نص الآيات وحده، ليس من الشرح
        for k, w in enumerate(ws):
            n = norm(w)
            if n: ref.append((i, k, n))
    sm = difflib.SequenceMatcher(None, [w for _, w in hyp], [w for _, _, w in ref], autojunk=False)
    anchors = {}                              # فقرة → [(ترتيب الكلمة، الوقت)]
    for a, b, n in sm.get_matching_blocks():
        for j in range(n):
            i, k, _ = ref[b + j]; anchors.setdefault(i, []).append((k, hyp[a + j][0]))

    dur, res, last = d['dur'], [], 0.0
    for i, n in enumerate(counts):
        an = anchors.get(i, [])
        if n == 0 or len(an) < max(2, min(4, n // 3)) or len(an) / n < 0.25:       # لم تُقرأ، أو لم تُتعرَّف
            continue
        ks = np.array([k for k, _ in an], float); ts = np.array([t for _, t in an], float)
        rate = (ts[-1] - ts[0]) / max(1.0, ks[-1] - ks[0]) if len(an) > 1 else 0.4
        rate = min(max(rate, 0.2), 1.0)                      # ثوانٍ لكل كلمة
        wt = np.interp(np.arange(n), ks, ts)
        wt[:int(ks[0])] = ts[0] - (ks[0] - np.arange(int(ks[0]))) * rate    # ما قبل أول كلمة متعرَّفة
        tail = np.arange(n) > ks[-1]; wt[tail] = ts[-1] + (np.arange(n)[tail] - ks[-1]) * rate
        wt = np.maximum.accumulate(np.clip(wt, last, dur))
        res.append({'i': i, 'st': round(float(wt[0]), 2), 'wt': [round(float(x), 2) for x in wt], 'matched': round(len(an) / n, 2)})
        last = float(wt[0])
    # النقرات المحفوظة أوقات دقيقة لبدايات الفقرات: نضبط عليها أقرب فقرة (كل نقرة لفقرة واحدة)
    pairs = sorted((abs(t - r['st']), ri, ti) for ri, r in enumerate(res) for ti, t in enumerate(d.get('taps', [])) if abs(t - r['st']) <= 7)
    usedR, usedT = set(), set()
    for _, ri, ti in pairs:
        if ri in usedR or ti in usedT: continue
        usedR.add(ri); usedT.add(ti); res[ri]['st'] = round(d['taps'][ti], 2); res[ri]['tap'] = True
    last = 0.0
    for k, r in enumerate(res):
        r['st'] = max(r['st'], last); nxt = res[k + 1]['st'] if k + 1 < len(res) else dur
        wt = [min(max(x, r['st']), max(nxt, r['st'])) for x in r['wt']]; wt[0] = r['st']
        for j in range(1, len(wt)): wt[j] = max(wt[j], wt[j - 1])
        r['wt'] = [round(x, 2) for x in wt]; last = r['st']
    json.dump({'lesson': d['lesson'], 'model': model, 'paras': res, 'total': len(counts),
               'aligned': len(res), 'match': round(sum(len(v) for v in anchors.values()) / max(1, len(ref)), 2)}, open(out, 'w'), ensure_ascii=False)
    print(json.dumps({'aligned': len(res), 'total': len(counts), 'match': round(sum(len(v) for v in anchors.values()) / max(1, len(ref)), 2)}))

main()
