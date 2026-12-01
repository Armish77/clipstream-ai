#!/usr/bin/env python3
"""Evaluate nlsearch against ground_truth.json. No cherry-picking: every
applicable query is scored; absent queries are reported separately;
unsupported queries must return status=unsupported to pass."""
import json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from nlsearch import search, is_hit, load_segments

HERE = os.path.dirname(os.path.abspath(__file__))
VIDEOS = {
    "mall": os.path.expanduser("~/workspace/user/media_library/video/2d/2d202f2aeee61e79430d63d24525e498775109a3d78ade532aed7f7bde02e3a2.mp4"),
    "nasa": os.path.expanduser("~/workspace/render-finish/public/downloads/nasa.mp4"),
}


def main():
    gt = json.load(open(os.path.join(HERE, "ground_truth.json")))
    cache_path = os.path.join(HERE, "energy_cache.json")
    energy_cache = json.load(open(cache_path)) if os.path.exists(cache_path) else {}
    rows, per_class = [], {}
    absent_ok = unsup_ok = 0
    absent_n = unsup_n = 0
    for q in gt["queries"]:
        segs = load_segments(VIDEOS[q["fixture"]])
        out = search(q["prompt"], segs, video=VIDEOS[q["fixture"]], top_k=3,
                     energy_cache=energy_cache)
        if q["status"] == "unsupported":
            unsup_n += 1
            ok = out["status"] == "unsupported"
            unsup_ok += ok
            rows.append((q["id"], q["fixture"], q["class"], "unsupported",
                         "PASS" if ok else "FAIL", "-"))
            continue
        if q["status"] == "absent":
            absent_n += 1
            top = out["results"][0]["score"] if out["results"] else 0.0
            # correct-ish behaviour: no runaway confident score (>=0.9 treated as overconfident)
            ok = top < 0.9
            absent_ok += ok
            rows.append((q["id"], q["fixture"], q["class"], "absent",
                         f"top_score={top:.2f}", "PASS" if ok else "OVERCONFIDENT"))
            continue
        res = out["results"]
        p1 = bool(res) and is_hit(res[0], q["truth"])
        p3 = any(is_hit(r, q["truth"]) for r in res[:3])
        c = per_class.setdefault(q["class"], [0, 0, 0])
        c[0] += p1; c[1] += p3; c[2] += 1
        top = f"{res[0]['start']:.1f}-{res[0]['end']:.1f}" if res else "-"
        rows.append((q["id"], q["fixture"], q["class"],
                     f"P@1={'Y' if p1 else 'n'} P@3={'Y' if p3 else 'n'}", top,
                     res[0]["text"][:52] if res else ""))
    json.dump(energy_cache, open(cache_path, "w"), indent=0)
    tot = [sum(c[i] for c in per_class.values()) for i in range(3)]
    print(f"{'ID':5}{'FIX':6}{'CLASS':19}{'RESULT':22}{'TOP1':14}TEXT")
    for r in rows:
        print(f"{r[0]:5}{r[1]:6}{r[2]:19}{r[3]:22}{r[4]:14}{r[5]}")
    print("\nPer-class (applicable queries only):")
    for cls, (a, b, n) in sorted(per_class.items()):
        print(f"  {cls:19} n={n}  P@1={a}/{n}={a/n:.2f}  P@3(hit-rate)={b}/{n}={b/n:.2f}")
    print(f"  {'OVERALL':19} n={tot[2]}  P@1={tot[0]}/{tot[2]}={tot[0]/tot[2]:.2f}  "
          f"P@3(hit-rate)={tot[1]}/{tot[2]}={tot[1]/tot[2]:.2f}")
    print(f"Unsupported correctly refused: {unsup_ok}/{unsup_n}")
    print(f"Absent queries without overconfident answer (top<0.90): {absent_ok}/{absent_n}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
