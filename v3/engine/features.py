"""Feature extraction: sentences, TF-IDF semantics, audio, visual. Stdlib+numpy+cv2 only."""
import json, math, re, subprocess
from collections import Counter
import numpy as np

STOP = set("the a an and or but is are was were to of in on at for with it its this that i you he she we they my your his her our their me him them am be been have has had do does did will would can could should what when where who how why which there here so as by from".split())
HOOK = re.compile(r"\b(why|how|what if|secret|never|biggest|shocking|mistake|truth|imagine|guess what|wait|listen|look|stop|no way|kyun|kaise|socho|dekho|suno|bataun)\b", re.I)
TURN = re.compile(r"\b(but|however|until|turns out|suddenly|actually|lekin|magar|phir)\b", re.I)
PAYOFF = re.compile(r"\b(because|therefore|that's why|finally|result|proof|isliye|pata chala|asliyat)\b", re.I)
NUM = re.compile(r"\b\d+(\.\d+)?\s*(%|percent|million|billion|crore|lakh|rs|rupees|seconds|minutes|days|years)?\b")

def load_cues(path):
    d = json.load(open(path))
    segs = d["segments"] if isinstance(d, dict) else d
    cues = []
    for s in segs:
        words = [{"text": w["text"], "start": float(w["start"]), "end": float(w["end"])} for w in s.get("words", [])]
        if not words:
            toks = s["text"].split()
            dur = (float(s["end"]) - float(s["start"])) / max(1, len(toks))
            words = [{"text": t, "start": float(s["start"]) + i * dur, "end": float(s["start"]) + (i + 1) * dur} for i, t in enumerate(toks)]
        cues.append({"start": float(s["start"]), "end": float(s["end"]), "text": s["text"].strip(), "words": words})
    return cues

def sentences(cues):
    """Sentence units: split inside a cue at terminal punctuation; a cue's
    trailing fragment is its own unit (Whisper cues are utterance units, and
    Hinglish vlog cues often carry no terminal punctuation at all)."""
    out = []
    for c in cues:
        cur = []
        for w in c["words"]:
            cur.append(w)
            if re.search(r"[.!?।]$", w["text"].strip()):
                out.append(_mk(cur)); cur = []
        if cur: out.append(_mk(cur))
    return [s for s in out if s["end"] > s["start"]]

QUESTION_START = re.compile(r"^(what|why|how|which|who|whom|whose|when|where|can|could|do|does|did|is|are|was|were|will|would|should|have|has|am|kya|kyun|kyu|kaise|kahan|kab|kaun|kitna|kitne|kitni|konsa|kaunsa|konsi|konsa|batao|bata)\b", re.I)
AUX_INVERSION = re.compile(r"\b(am|is|are|was|were|do|does|did|can|could|will|would|should|have|has)\s+(you|we|he|she|it|they|i)\b", re.I)
HINGLISH_Q = re.compile(r"\b(kya|kyun|kaise|kahan|kaun|kitna|kitne|kitni|konsa|kaunsa|konsi)\b", re.I)
ANSWER_START = re.compile(r"^(yes|yeah|yep|no|nope|nahi|nahin|haan|han|bilkul|definitely|probably|sure|okay|ok|fine|matlab|actually)\b", re.I)

def is_question(sent):
    """Semantic question detection that does NOT rely on terminal punctuation:
    Whisper Hinglish fragments routinely drop '?', so interrogative word order
    (wh-words, auxiliary inversion, Hinglish interrogatives kya/kyun/kaise/
    kahan/kaun/kitna/konsa) is the signal."""
    t = sent["text"].strip()
    if "?" in t: return True
    if QUESTION_START.search(t): return True
    if AUX_INVERSION.search(t): return True
    if HINGLISH_Q.search(t): return True
    return False

def is_answer(sent, qsent=None):
    """Is `sent` a plausible answer to the preceding question `qsent`?
    Dialogue turn-taking is the base signal (the turn right after a question
    is its answer by default); affirmation/negation openers, content-word
    echo with the question, payoff/number content, or short-fragment length
    each raise confidence. A sentence that is itself a question is not an
    answer (it opens a new exchange)."""
    if is_question(sent): return False
    t = sent["text"].strip()
    if ANSWER_START.search(t): return True
    toks = set(_toks(t))
    if qsent is not None and toks & set(_toks(qsent["text"])): return True
    if PAYOFF.search(t) or NUM.search(t): return True
    if len(sent["words"]) <= 8: return True
    return False

def answer_index(sents, qi):
    """Index of the sentence answering the question at sents[qi], or None.
    Only the immediately following turn can answer (dialogue adjacency)."""
    if qi + 1 < len(sents) and is_answer(sents[qi + 1], sents[qi]):
        return qi + 1
    return None

def _mk(words):
    return {"start": words[0]["start"], "end": words[-1]["end"],
            "text": " ".join(w["text"] for w in words), "words": words,
            "complete_end": bool(re.search(r"[.!?।]$", words[-1]["text"].strip()))}

def _toks(text):
    return [t for t in re.findall(r"[\w']+", text.lower()) if t not in STOP and len(t) > 1]

def tfidf_vectors(texts):
    """Word unigram+bigram TF-IDF (L2-normalised). Language-agnostic: works for Hinglish."""
    docs = []
    for t in texts:
        tk = _toks(t)
        docs.append(tk + [a + "_" + b for a, b in zip(tk, tk[1:])])
    df = Counter()
    for d in docs: df.update(set(d))
    n = max(1, len(docs)); vocab = {t: i for i, t in enumerate(sorted(df))}
    idf = np.array([math.log((n + 1) / (df[t] + 1)) + 1 for t in vocab])
    V = np.zeros((len(docs), len(vocab)))
    for i, d in enumerate(docs):
        for t, c in Counter(d).items(): V[i, vocab[t]] = c
        V[i] *= idf
        nrm = np.linalg.norm(V[i]);  V[i] = V[i] / nrm if nrm else V[i]
    return V

def loudness_series(video, bucket=2.0):
    """Per-bucket RMS dB via ffmpeg astats. Returns list of (t, db)."""
    cmd = ["ffmpeg", "-v", "info", "-i", video, "-af", f"astats=metadata=1:reset={int(bucket * 48000)}", "-f", "null", "-"]
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
    vals = [float(m) for m in re.findall(r"RMS level dB: (-?[\d.]+|-inf)", p.stderr) if m != "-inf"]
    return [(i * bucket, v) for i, v in enumerate(vals)]

def visual_series(video, yunet_path, step=2.0):
    """Sample frames via ffmpeg thumbnail extraction (fast seek-decode, small
    frames only): scene-change score (hist diff) + YuNet face count."""
    import cv2, glob, os, tempfile
    det = None
    try:
        det = cv2.FaceDetectorYN.create(yunet_path, "", (320, 240), 0.6)
    except Exception:
        det = None
    out = []
    with tempfile.TemporaryDirectory() as td:
        pat = os.path.join(td, "f%05d.jpg")
        subprocess.run(["ffmpeg", "-v", "error", "-i", video, "-vf",
                        f"fps=1/{step},scale=320:-2", "-q:v", "5", pat],
                       capture_output=True, timeout=280)
        files = sorted(glob.glob(os.path.join(td, "f*.jpg")))
        prev = None
        for k, fp in enumerate(files):
            fr = cv2.imread(fp)
            if fr is None: continue
            small = cv2.resize(fr, (160, 90))
            hist = cv2.calcHist([cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)], [0], None, [32], [0, 256]).flatten()
            hist = hist / (hist.sum() + 1e-9)
            cut = 0.0 if prev is None else float(0.5 * np.abs(hist - prev).sum())
            prev = hist
            faces = 0
            if det is not None:
                try:
                    h, w = fr.shape[:2]; det.setInputSize((w, h))
                    _, f = det.detect(fr); faces = 0 if f is None else len(f)
                except Exception: faces = 0
            out.append({"t": round(k * step, 2), "cut": round(cut, 4), "faces": int(faces)})
    return out
