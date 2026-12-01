"""Clipvoro V3 intelligence engine: candidates -> scoring -> ranking -> boundary refinement.

Architectures:
  A = transcript-semantic (TF-IDF centrality, hook/QA/topic-shift) + audio energy + silence structure
  B = A + scene-cut density + face presence/change (YuNet)
Genre profiles change weights AND window strategy. Deterministic: no RNG anywhere.
"""
import math, re
import numpy as np
from features import sentences, tfidf_vectors, HOOK, TURN, PAYOFF, NUM, is_question, answer_index

GENRES = {
    # weights: sem, hook, qa, energy, silence, visual(B only), face(B only); window target seconds
    "explainer": {"w": dict(sem=0.30, hook=0.15, qa=0.25, energy=0.10, sil=0.05, vis=0.08, face=0.07), "win": 30},
    "vlog":      {"w": dict(sem=0.20, hook=0.20, qa=0.12, energy=0.20, sil=0.05, vis=0.13, face=0.10), "win": 24},
    "podcast":   {"w": dict(sem=0.30, hook=0.15, qa=0.30, energy=0.05, sil=0.10, vis=0.02, face=0.08), "win": 40},
}

def detect_genre(sents, vis=None):
    """Genre from measurable signals: question density, speech rate, cut rate, face rate."""
    text = " ".join(s["text"] for s in sents)
    words = max(1, len(text.split()))
    q = text.count("?")
    dur = max(1.0, sents[-1]["end"] - sents[0]["start"]) if sents else 1.0
    q_per_min = q / (dur / 60.0)
    cuts_per_min = 0.0; face_rate = 0.0
    if vis:
        cuts_per_min = sum(1 for v in vis if v["cut"] > 0.35) / (dur / 60.0)
        face_rate = sum(1 for v in vis if v["faces"] > 0) / max(1, len(vis))
    avg_sent_words = words / max(1, len(sents))
    sig = {"q_per_min": round(q_per_min, 2), "cuts_per_min": round(cuts_per_min, 2),
           "face_rate": round(face_rate, 2), "avg_sent_words": round(avg_sent_words, 1)}
    # Very high question density wins over cut rate: a rapid-fire Q&A montage
    # (NASA fixture: q=12.3/min, cuts=19.3/min) is an explainer, not a vlog.
    if q_per_min >= 5.5:
        return "explainer", sig
    if cuts_per_min >= 6 or (vis and face_rate > 0.5 and q_per_min < 4):
        return "vlog", sig
    if q_per_min >= 4:
        return "explainer", sig
    # No-visual fallback (Arch A): short fragmented dialogue turns = vlog-style;
    # long monologue sentences with few questions = podcast-style.
    if avg_sent_words <= 7:
        return "vlog", sig
    return "podcast", sig

def candidates(sents, duration, win, min_s=15, max_s=48):
    """Sentence-aligned windows: start/end always on sentence boundaries."""
    out = []
    for i in range(len(sents)):
        for j in range(i, len(sents)):
            d = sents[j]["end"] - sents[i]["start"]
            if d > max_s: break
            if min_s <= d:
                out.append({"i": i, "j": j, "start": sents[i]["start"], "end": sents[j]["end"]})
            elif d >= win * 0.6 and j == len(sents) - 1:
                out.append({"i": i, "j": j, "start": sents[i]["start"], "end": sents[j]["end"]})
    # keep, per start, the window closest to target length + full windows; dedupe
    best = {}
    for c in out:
        key = (c["i"], c["j"])
        best[key] = c
    return sorted(best.values(), key=lambda c: (c["start"], c["end"]))

def _win_feats(c, sents, V, centroid, loud, vis, genre_w):
    ss = sents[c["i"]:c["j"] + 1]
    text = " ".join(s["text"] for s in ss)
    vec = V[c["i"]:c["j"] + 1].mean(axis=0)
    nrm = np.linalg.norm(vec); vec = vec / nrm if nrm else vec
    sem = float(max(0.0, vec @ centroid))
    first = ss[0]["text"]
    hook = (1.0 if HOOK.search(first) else 0.0) * 0.6 + (1.0 if "?" in first else 0.0) * 0.4
    if HOOK.search(text[:200]): hook = max(hook, 0.7)
    # QA feature (D1 fix): reward ANSWERED questions, not merely contained
    # ones. A question counts only when its answer sentence (dialogue-
    # adjacent, semantically detected — punctuation not required) is also
    # inside the window. `dangle` flags a window ending on an unanswered
    # question; run() applies a multiplicative penalty for it.
    q_idx = [c["i"] + k for k, s in enumerate(ss) if is_question(s)]
    answered = sum(1 for qi in q_idx if answer_index(sents, qi) is not None and answer_index(sents, qi) <= c["j"])
    qa = min(1.0, answered / 2.0)
    if TURN.search(text): qa = min(1.0, qa + 0.2)
    # The window's last sentence being a question means its answer (the next
    # turn, by dialogue adjacency) is necessarily outside the window.
    dangle = 1.0 if (ss and is_question(ss[-1])) else 0.0
    if PAYOFF.search(text) or NUM.search(text): sem = min(1.0, sem + 0.1)
    # audio energy: mean normalised loudness in window + onset bonus
    seg = [db for t, db in loud if c["start"] <= t < c["end"]]
    energy = 0.5
    if seg and loud:
        alldb = [db for _, db in loud]; lo, hi = min(alldb), max(alldb)
        energy = float(np.mean([(v - lo) / (hi - lo + 1e-9) for v in seg]))
    # silence structure: penalise long internal pauses (>1.2s gaps between sentences)
    gaps = [ss[k + 1]["start"] - ss[k]["end"] for k in range(len(ss) - 1)]
    sil = 1.0 - min(1.0, sum(max(0.0, g - 1.2) for g in gaps) / 4.0) if gaps else 1.0
    vis_s, face_s = 0.0, 0.0
    if vis:
        w = [v for v in vis if c["start"] <= v["t"] < c["end"]]
        if w:
            vis_s = min(1.0, sum(1 for v in w if v["cut"] > 0.35) / 4.0)
            face_s = sum(1 for v in w if v["faces"] > 0) / len(w)
    return dict(sem=round(sem, 4), hook=round(hook, 4), qa=round(qa, 4), energy=round(energy, 4),
                sil=round(sil, 4), vis=round(vis_s, 4), face=round(face_s, 4),
                dangle=dangle, answered=answered, questions=len(q_idx))

def refine(c, sents, duration, max_s=48):
    """Contextual boundary refinement (D1). Boundaries stay on exact word
    timestamps of sentence units — never mid-word. Rules, in order:
      1. Trim a trailing sentence fragment while the window stays long.
      2. QUESTION->ANSWER COMPLETION: if the window now ends on a question
         whose answer is the next sentence, extend the end to include the
         answer — punctuation on the answer is NOT required (that was the
         original defect: Hinglish answers carry no terminal punctuation).
         One short follow-on turn may ride along with the answer.
      3. Generic payoff extension: a short, punctuation-complete next
         sentence may still be included (pre-D1 behaviour).
      4. DANGLING-QUESTION TRIM: if the end is still an unanswered question
         (no answer exists, or the cap blocks it) and dropping the question
         keeps >=15 s, drop it rather than ship a clip that ends mid-exchange.
      5. START CONTEXT: if the window opens on a short answer fragment whose
         question is the immediately preceding sentence, pull the start back
         to include the question when the cap allows."""
    i, j = c["i"], c["j"]
    while j > i and not sents[j]["complete_end"] and (sents[j]["end"] - sents[i]["start"]) > 20:
        j -= 1
    # (2) answer completion
    if j + 1 < len(sents) and is_question(sents[j]) and answer_index(sents, j) == j + 1 \
            and sents[j + 1]["end"] - sents[i]["start"] <= max_s:
        j += 1
        if j + 1 < len(sents) and len(sents[j + 1]["words"]) <= 8 \
                and sents[j + 1]["end"] - sents[i]["start"] <= max_s:
            j += 1
    # (3) generic payoff extension
    elif j + 1 < len(sents) and sents[j + 1]["end"] - sents[i]["start"] <= max_s \
            and len(sents[j + 1]["words"]) <= 8 and sents[j + 1]["complete_end"]:
        j += 1
    # (4) dangling-question trim: the end sentence is a question, so its
    # answer (the next turn) is outside the window by construction; drop the
    # question if what remains is still a viable clip.
    if is_question(sents[j]) and j > i and sents[j - 1]["end"] - sents[i]["start"] >= 15:
        j -= 1
    # (5) start context: pull the question in front of an opening answer fragment
    if i > 0 and len(sents[i]["words"]) <= 6 and not is_question(sents[i]) \
            and is_question(sents[i - 1]) and answer_index(sents, i - 1) == i \
            and sents[j]["end"] - sents[i - 1]["start"] <= max_s:
        i -= 1
    return {"start": sents[i]["start"], "end": min(sents[j]["end"], duration), "i": i, "j": j}

def run(cues, duration, loud, vis, arch="A", genre=None, topk=None, event_fn=None):
    sents = sentences(cues)
    if not sents: return {"genre": genre or "explainer", "clips": [], "n_sentences": 0}
    g, sig = detect_genre(sents, vis if arch == "B" else None)
    if genre: g = genre
    prof = GENRES[g]; w = dict(prof["w"])
    if arch == "A":
        w["vis"] = 0.0; w["face"] = 0.0
        tot = sum(w.values()); w = {k: v / tot for k, v in w.items()}
    V = tfidf_vectors([s["text"] for s in sents])
    centroid = V.mean(axis=0); n = np.linalg.norm(centroid); centroid = centroid / n if n else centroid
    cands = candidates(sents, duration, prof["win"])
    scored = []
    for c in cands:
        f = _win_feats(c, sents, V, centroid, loud, vis if arch == "B" else None, w)
        d = c["end"] - c["start"]
        fit = math.exp(-0.5 * ((d - prof["win"]) / (prof["win"] * 0.55)) ** 2)
        score = sum(w[k] * f[k] for k in w) * (0.55 + 0.45 * fit) * (1.0 - 0.35 * f["dangle"])
        if event_fn is not None:
            # P7(b)->(a): optional audio-event bonus (laughter/applause/burst
            # proxy 0..1 supplied by the caller). Off by default; the D1
            # benchmark numbers were produced with event_fn=None.
            evt = float(event_fn(c["start"], c["end"]))
            f["evt"] = round(evt, 4)
            score += 0.10 * evt * (0.55 + 0.45 * fit)
        scored.append({**c, "feats": f, "score": round(score, 5)})
    scored.sort(key=lambda x: (-x["score"], x["start"], x["end"]))
    if topk is None:
        from math import floor
        topk = max(1, min(3, int(duration // 30)))
    chosen = []
    for c in scored:
        if any(min(x["end"], c["end"]) - max(x["start"], c["start"]) > 2.0 for x in chosen): continue
        r = refine(c, sents, duration)
        if any(min(x["end"], r["end"]) - max(x["start"], r["start"]) > 2.0 for x in chosen): continue
        chosen.append({**r, "score": c["score"], "feats": c["feats"],
                       "text": " ".join(s["text"] for s in sents[r["i"]:r["j"] + 1])})
        if len(chosen) >= topk: break
    chosen.sort(key=lambda x: x["start"])
    return {"genre": g, "genre_signals": sig, "arch": arch, "n_sentences": len(sents),
            "n_candidates": len(cands), "clips": chosen}
