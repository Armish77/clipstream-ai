"""CLI: python cli.py --video V --transcript T --duration D --arch A|B --out O.json [--genre G]"""
import argparse, json, os, sys, time, resource
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from features import load_cues, loudness_series, visual_series
import engine

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--video", required=True); ap.add_argument("--transcript", required=True)
    ap.add_argument("--duration", type=float, required=True)
    ap.add_argument("--arch", choices=["A", "B"], required=True)
    ap.add_argument("--out", required=True); ap.add_argument("--genre", default=None)
    ap.add_argument("--audio-events", action="store_true", help="P7(b): add laughter/applause audio-event bonus")
    ap.add_argument("--yunet", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "server", "models", "face_detection_yunet_2023mar.onnx"))
    a = ap.parse_args()
    t0 = time.time()
    cues = load_cues(a.transcript)
    loud = loudness_series(a.video)
    vis = visual_series(a.video, os.path.normpath(a.yunet)) if a.arch == "B" else None
    event_fn = None
    if a.audio_events:
        sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "nlsearch"))
        from audio_events import AudioEvents
        ev = AudioEvents(a.video)
        event_fn = lambda s, e: max(ev.span(s, e)["laugh_score"], ev.span(s, e)["applause_score"])
    res = engine.run(cues, a.duration, loud, vis, arch=a.arch, genre=a.genre, event_fn=event_fn)
    res["wall_s"] = round(time.time() - t0, 2)
    res["peak_rss_mb"] = round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 1)
    json.dump(res, open(a.out, "w"), indent=1)
    print(json.dumps({k: res[k] for k in ("genre", "arch", "wall_s", "peak_rss_mb", "n_candidates")}))
    for c in res["clips"]: print(f"  {c['start']:.2f}-{c['end']:.2f} score={c['score']} :: {c['text'][:90]}")

if __name__ == "__main__": main()
