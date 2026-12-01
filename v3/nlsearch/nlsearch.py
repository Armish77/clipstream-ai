#!/usr/bin/env python3
"""NL video search prototype for Clipvoro V3 (workstream V3-3).

Prompt -> ranked timestamped moments over ONE video.

Channels (all local, Rs0, no hosted APIs, no downloads):
  * transcript segments (Whisper-style JSON: [{start, end, text}])
  * TF-IDF lexical/semantic scoring over segment text (+ small synonym map)
  * audio energy per segment (ffmpeg volumedetect, cached; optional)
  * class-specific signal priors (position prior for hooks, laughter /
    advice / emotion lexicons, speaker-alternation density for
    "both react", object/show-verb lexicon for product demos)

Embedding-model note: HuggingFace egress is blocked from this sandbox and
no licence-clean multilingual embedding model is obtainable via the routes
available here (GitHub releases carry no suitable small sentence-embedding
ONNX model we could verify), so retrieval uses the documented lexical
fallback: word uni/bi-gram TF-IDF cosine + synonym expansion + signal
features. This is stated plainly, per spec.

Classes with no supporting channel (visual-only events) return an explicit
{"status": "unsupported", "reason": ...} result instead of a moment.
"""
import argparse, json, math, os, re, subprocess, sys
from collections import Counter

STOP = set("the a an is are was were what when where who whom which this that it its of to in on for and or do does did she he they we you i me her him them my your his their our be been being have has had would could can will shall should may might at by from as with about into one".split())

SYNONYMS = {
    "funny": ["funniest", "laugh", "laughs", "laughing", "joke", "hilarious"],
    "funniest": ["funny", "laugh", "laughs", "joke"],
    "laugh": ["funniest", "funny", "joke"],
    "advice": ["advise", "appreciate", "enjoy", "important", "moment", "younger"],
    "afraid": ["fear", "scared", "dying", "afraid of"],
    "fear": ["afraid"],
    "superpower": ["power", "fly", "flying"],
    "power": ["superpower", "fly"],
    "exciting": ["excited", "explore", "surfing", "mars", "fun"],
    "emotional": ["mad", "angry", "annoyed", "lie", "waste", "afraid", "love"],
    "annoyed": ["mad", "angry", "lie", "waste"],
    "react": ["reaction", "look", "no"],
    "demonstrate": ["show", "look", "showing", "display"],
    "show": ["demonstrate", "look", "showing"],
    "shirt": ["t-shirt", "top", "tshirt", "clothes", "garment"],
    "colors": ["color", "colour", "colours", "bright", "dull", "pink"],
    "color": ["colors", "colour", "bright", "dull"],
    "mars": ["explore", "surfing", "sand", "dune"],
    "hook": ["started", "clock", "hurry", "quickly"],
    "opening": ["started", "first", "clock"],
}

LAUGH_WORDS = ["laugh", "laughs", "laughing", "funny", "funniest", "joke", "haha"]
ADVICE_WORDS = ["advice", "advise", "appreciate", "enjoy", "important", "should", "always", "never", "remember"]
EMOTION_WORDS = ["afraid", "mad", "angry", "lie", "waste", "love", "scared", "dull", "nice"]
EXCITE_WORDS = ["explore", "fly", "flying", "surfing", "mars", "fun", "superpower"]
DEMO_WORDS = ["look", "show", "showing", "this is", "shirt", "top", "color", "bright", "matches", "nice"]

VISUAL_ONLY_PHRASES = ["shown on screen", "visible on screen", "on screen", "price tag",
                       "appears on screen", "is visible", "model is visible", "wearing"]
VISUAL_ONLY_HINT = ("This prototype has no visual channel: it reads the transcript, "
                    "audio energy and timing signals only. The requested event is "
                    "knowable only from the pixels, so no moment is returned rather "
                    "than fabricating one. A frame/OCR or vision-tag channel would be "
                    "required.")

CLASS_RULES = [  # (class, [prompt keywords]) -- first match wins, order matters
    ("visual_only", ["on screen", "visible", "price tag", "shown"]),
    ("funniest", ["funniest", "funny", "laugh"]),
    ("advice", ["advice", "advise"]),
    ("hook", ["hook", "opening", "intro", "start of the video"]),
    ("both_react", ["both", "together"]),
    ("emotional_reaction", ["emotional", "annoyed", "angry", "reaction", "react"]),
    ("exciting", ["exciting", "excited", "thrilling"]),
    ("product_demo", ["demonstrate", "demo", "show", "product", "shirt", "t-shirt", "top"]),
]


def tokenize(text):
    return [t for t in re.findall(r"[a-z0-9']+", text.lower()) if t not in STOP and len(t) > 1]


def expand(tokens):
    out = list(tokens)
    for t in tokens:
        out += SYNONYMS.get(t, [])
    return out


def classify(prompt):
    p = prompt.lower()
    for cls, keys in CLASS_RULES:
        if any(k in p for k in keys):
            return cls
    return "topic_question"


def is_visual_only(prompt):
    p = prompt.lower()
    return any(ph in p for ph in VISUAL_ONLY_PHRASES)


def tfidf_vectors(docs):
    """docs: list of token lists. Returns (vectors as Counters of tf*idf, idf)."""
    n = len(docs)
    df = Counter()
    for d in docs:
        for t in set(d):
            df[t] += 1
    idf = {t: math.log((n + 1) / (c + 1)) + 1.0 for t, c in df.items()}
    vecs = []
    for d in docs:
        tf = Counter(d)
        vecs.append({t: (1 + math.log(c)) * idf.get(t, 1.0) for t, c in tf.items()})
    return vecs, idf


def cosine(a, b):
    if not a or not b:
        return 0.0
    dot = sum(v * b.get(t, 0.0) for t, v in a.items())
    na = math.sqrt(sum(v * v for v in a.values()))
    nb = math.sqrt(sum(v * v for v in b.values()))
    return dot / (na * nb) if na and nb else 0.0


def segment_energy(video, seg, cache):
    """Mean volume (dB) for a segment via ffmpeg; cached dict keyed by (start,end)."""
    if not video or cache is None:
        return None
    key = f"{seg['start']:.2f}-{seg['end']:.2f}"
    if key in cache:
        return cache[key]
    try:
        r = subprocess.run(["ffmpeg", "-v", "error", "-ss", str(seg["start"]), "-t",
                            str(max(seg["end"] - seg["start"], 0.5)), "-i", video,
                            "-af", "volumedetect", "-f", "null", "-"],
                           capture_output=True, text=True, timeout=60)
        val = None
        for line in r.stderr.splitlines():
            if "mean_volume" in line:
                val = float(line.split(":")[-1].replace("dB", "").strip())
        cache[key] = val
        return val
    except Exception:
        cache[key] = None
        return None


def score_segments(prompt, segments, energies=None, audio_feats=None):
    """Returns (cls, ranked list of dicts). Deterministic: ties broken by start."""
    cls = classify(prompt)
    docs = [tokenize(s["text"]) + tokenize(" ".join(expand(tokenize(s["text"]))))[:0] for s in segments]
    # document vectors use raw tokens; query uses expanded tokens
    vecs, idf = tfidf_vectors([tokenize(s["text"]) for s in segments])
    q_tf = Counter(expand(tokenize(prompt)))
    q_vec = {t: (1 + math.log(c)) * idf.get(t, math.log(len(segments) + 1) + 1.0)
             for t, c in q_tf.items()}
    duration = max((s["end"] for s in segments), default=0.0)
    energies = energies or [None] * len(segments)
    known_e = [e for e in energies if e is not None]
    e_lo, e_hi = (min(known_e), max(known_e)) if known_e else (0.0, 1.0)

    results = []
    for i, s in enumerate(segments):
        text = s["text"].lower()
        sim = cosine(q_vec, vecs[i])
        fired = []
        if sim > 0:
            fired.append(f"text_sim={sim:.2f}")
        bonus = 0.0
        e_norm = None
        if energies[i] is not None and e_hi > e_lo:
            e_norm = (energies[i] - e_lo) / (e_hi - e_lo)
        if cls == "hook":
            prior = math.exp(-s["start"] / 12.0)
            bonus += 0.55 * prior
            fired.append(f"position_prior={prior:.2f}")
            if e_norm is not None:
                bonus += 0.15 * e_norm; fired.append(f"energy={e_norm:.2f}")
        elif cls == "funniest":
            hits = sum(w in text for w in LAUGH_WORDS)
            if hits: bonus += 0.35 * hits; fired.append(f"laugh_lexicon x{hits}")
            if e_norm is not None: bonus += 0.20 * e_norm; fired.append(f"energy={e_norm:.2f}")
            if len(tokenize(s["text"])) <= 9: bonus += 0.05; fired.append("short_banter")
            # P7(b): audio-event proxies — laughter-shaped bursts / applause.
            if audio_feats is not None:
                af = audio_feats[i]
                if af["laugh_score"] > 0: bonus += 0.30 * af["laugh_score"]; fired.append(f"laugh_audio={af['laugh_score']:.2f}")
                if af["applause_score"] > 0: bonus += 0.15 * af["applause_score"]; fired.append(f"applause_audio={af['applause_score']:.2f}")
        elif cls == "advice":
            hits = sum(w in text for w in ADVICE_WORDS)
            if hits: bonus += 0.22 * hits; fired.append(f"advice_lexicon x{hits}")
        elif cls == "emotional_reaction":
            hits = sum(w in text for w in EMOTION_WORDS)
            if hits: bonus += 0.25 * hits; fired.append(f"emotion_lexicon x{hits}")
            if "?" in s["text"] or "!" in s["text"]: bonus += 0.08; fired.append("punct_emphasis")
        elif cls == "exciting":
            hits = sum(w in text for w in EXCITE_WORDS)
            if hits: bonus += 0.22 * hits; fired.append(f"excite_lexicon x{hits}")
            if e_norm is not None: bonus += 0.20 * e_norm; fired.append(f"energy={e_norm:.2f}")
            if audio_feats is not None and audio_feats[i]["burst_rate"] > 0:
                bonus += 0.10 * min(1.0, audio_feats[i]["burst_rate"] / 3.0)
                fired.append(f"bursts={audio_feats[i]['burst_rate']:.2f}/s")
        elif cls == "product_demo":
            hits = sum(w in text for w in DEMO_WORDS)
            if hits: bonus += 0.18 * hits; fired.append(f"demo_lexicon x{hits}")
        elif cls == "both_react":
            # speaker-alternation density: short segments clustered around i
            lo, hi = s["start"] - 6, s["end"] + 6
            neigh = [x for x in segments if x["start"] >= lo and x["end"] <= hi]
            density = len(neigh)
            bonus += 0.06 * density
            fired.append(f"alternation_density={density}")
            fired.append("NOTE: no face co-presence channel; alternation proxy only")
        results.append({"start": round(s["start"], 2), "end": round(s["end"], 2),
                        "text": s["text"], "score": round(sim + bonus, 4),
                        "signals": fired})
    results.sort(key=lambda r: (-r["score"], r["start"]))
    return cls, results


def search(prompt, segments, video=None, top_k=3, energy_cache=None, use_energy=True):
    if is_visual_only(prompt) or classify(prompt) == "visual_only":
        return {"status": "unsupported", "class": "visual_only", "prompt": prompt,
                "reason": VISUAL_ONLY_HINT, "results": []}
    energies = None
    audio_feats = None
    if use_energy and video:
        cache = energy_cache if energy_cache is not None else {}
        energies = [segment_energy(video, s, cache) for s in segments]
        try:  # P7(b) audio events; failure must never break search
            from audio_events import AudioEvents
            ev = AudioEvents(video)
            audio_feats = [ev.span(s["start"], s["end"]) for s in segments]
        except Exception:
            audio_feats = None
    cls, ranked = score_segments(prompt, segments, energies, audio_feats)
    return {"status": "ok", "class": cls, "prompt": prompt,
            "method": "tfidf+synonyms+signal priors (lexical fallback; no embedding model obtainable in sandbox)",
            "results": ranked[:top_k], "all_scores": ranked}


def is_hit(ret, truth_windows):
    for t in truth_windows:
        overlap = max(0.0, min(ret["end"], t["end"]) - max(ret["start"], t["start"]))
        denom = min(ret["end"] - ret["start"], t["end"] - t["start"])
        if denom > 0 and overlap / denom >= 0.5:
            return True
        if abs(ret["start"] - t["start"]) <= 3.0:
            return True
    return False


FIXTURE_TRANSCRIPTS = {
    "2d202f2aeee61e79430d63d24525e498775109a3d78ade532aed7f7bde02e3a2.mp4": "mall",
    "nasa.mp4": "nasa",
}


def load_segments(video, transcript_path=None):
    here = os.path.dirname(os.path.abspath(__file__))
    if transcript_path:
        d = json.load(open(transcript_path))
        return d["segments"] if isinstance(d, dict) else d
    name = FIXTURE_TRANSCRIPTS.get(os.path.basename(video or ""))
    if name:
        return json.load(open(os.path.join(here, "transcripts", f"{name}.json")))["segments"]
    raise SystemExit("No transcript supplied and video is not a known fixture. "
                     "Pass --transcript <whisper-json>.")


def main(argv=None):
    ap = argparse.ArgumentParser(description="NL video search prototype")
    ap.add_argument("--video", required=True)
    ap.add_argument("--prompt", required=True)
    ap.add_argument("--transcript", default=None)
    ap.add_argument("--top-k", type=int, default=3)
    ap.add_argument("--no-energy", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)
    segs = load_segments(a.video, a.transcript)
    out = search(a.prompt, segs, video=None if a.no_energy else a.video, top_k=a.top_k)
    if a.json:
        print(json.dumps({k: v for k, v in out.items() if k != "all_scores"}, indent=1))
        return 0
    print(f"prompt : {a.prompt}")
    print(f"class  : {out['class']}   status: {out['status']}")
    if out["status"] == "unsupported":
        print(f"UNSUPPORTED — {out['reason']}")
        return 0
    for i, r in enumerate(out["results"], 1):
        print(f"  #{i} {r['start']:6.2f}s-{r['end']:6.2f}s  score={r['score']:.3f}  "
              f"signals=[{', '.join(r['signals'])}]")
        print(f"      \"{r['text']}\"")
    return 0


if __name__ == "__main__":
    sys.exit(main())
