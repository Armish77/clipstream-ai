"""Pre-registered mechanical evaluation. Criteria fixed BEFORE scoring (see report §2):
Per clip (0-10 each):
  boundary  = 10 if start==a word start AND end==a word end (word timestamps), else 0/partial
  context   = start is first word of a sentence unit (10) else 4; end completes a sentence (punct) +5, else +2
  relevance = hook-or-question in first sentence (4) + payoff/turn/number anywhere (3) + >=12 content words (3)
Set level:
  publishable = clip passes ALL: boundary==10, starts at sentence start, duration 15-60s, >=8 words,
                no overlap with sibling picks. Rate = publishable / total picks.
Human annotation (relevance/publishable judgement) is recorded separately in the report, not here.
"""
import json, re, sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from features import load_cues, sentences, HOOK, TURN, PAYOFF, NUM, is_question, answer_index

def score_set(cues, picks):
    sents = sentences(cues)
    sent_starts = {round(s["start"], 2) for s in sents}
    word_starts = {round(w["start"], 2) for c in cues for w in c["words"]}
    word_ends = {round(w["end"], 2) for c in cues for w in c["words"]}
    sent_by_start = {round(s["start"], 2): s for s in sents}
    rows = []
    for p in picks:
        s, e = round(p["start"], 2), round(p["end"], 2)
        b = (5 if s in word_starts else 0) + (5 if e in word_ends else 0)
        starts_sent = s in sent_starts
        end_sent = None
        for st in sents:
            if abs(st["end"] - e) < 0.05: end_sent = st
        ctx = (10 if starts_sent else 4) * 0.5 + (5 if (end_sent and end_sent["complete_end"]) else 2)
        text = p.get("text") or " ".join(st["text"] for st in sents if st["start"] >= s - 0.05 and st["end"] <= e + 0.05)
        first = text.split(". ")[0]
        rel = (4 if (HOOK.search(first) or "?" in first) else 0) + (3 if (PAYOFF.search(text) or TURN.search(text) or NUM.search(text)) else 0) + (3 if len(text.split()) >= 12 else 0)
        dur = e - s
        pub = bool(b == 10 and starts_sent and 15 <= dur <= 60 and len(text.split()) >= 8)
        # Supplementary D1 metric (added 2026-12-01, does not alter the
        # pre-registered criteria above): of the questions whose text falls
        # inside the pick, what fraction have their answer sentence inside
        # the pick too? ends_on_question flags the original D1 defect.
        inside = [k for k, st in enumerate(sents) if st["start"] >= s - 0.05 and st["end"] <= e + 0.05]
        qs_in = [k for k in inside if is_question(sents[k])]
        qa_done = sum(1 for k in qs_in if answer_index(sents, k) is not None and answer_index(sents, k) in inside)
        qa_completion = round(qa_done / len(qs_in), 2) if qs_in else None
        ends_q = bool(inside) and is_question(sents[inside[-1]])
        rows.append({"start": s, "end": e, "dur": round(dur, 1), "boundary": b, "context": round(ctx, 1),
                     "relevance": rel, "publishable_mech": pub, "text": text[:110],
                     "qa_completion": qa_completion, "ends_on_question": ends_q})
    for i in range(len(rows)):
        for j in range(i + 1, len(rows)):
            if min(rows[i]["end"], rows[j]["end"]) - max(rows[i]["start"], rows[j]["start"]) > 0:
                rows[i]["publishable_mech"] = rows[j]["publishable_mech"] = False
    n = max(1, len(rows))
    qac = [r["qa_completion"] for r in rows if r["qa_completion"] is not None]
    return {"clips": rows,
            "mean_boundary": round(sum(r["boundary"] for r in rows) / n, 1),
            "mean_context": round(sum(r["context"] for r in rows) / n, 1),
            "mean_relevance": round(sum(r["relevance"] for r in rows) / n, 1),
            "publishable_rate": round(sum(1 for r in rows if r["publishable_mech"]) / n, 2),
            "mean_qa_completion": round(sum(qac) / len(qac), 2) if qac else None,
            "any_ends_on_question": any(r["ends_on_question"] for r in rows)}

if __name__ == "__main__":
    work = os.path.expanduser("~/workspace/intelligence-v3/work")
    baseline = {"mall": [{"start": 20.28, "end": 46.18}], "nasa": [{"start": 2.08, "end": 29.01}, {"start": 43.25, "end": 65.23}]}
    out = {}
    for fx in ("mall", "nasa"):
        cues = load_cues(os.path.join(work, f"{fx}-transcript.json"))
        out[fx] = {"baseline": score_set(cues, baseline[fx])}
        for arch in ("A", "B", "A2", "B2"):
            p = os.path.join(work, f"{fx}-{arch}.json")
            if os.path.exists(p):
                d = json.load(open(p))
                out[fx][arch] = {**score_set(cues, d["clips"]), "genre": d["genre"], "wall_s": d["wall_s"], "peak_rss_mb": d["peak_rss_mb"]}
    json.dump(out, open(os.path.join(work, "scores.json"), "w"), indent=1)
    print(json.dumps(out, indent=1))
