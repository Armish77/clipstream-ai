"""Multi-person sampler for the Camera Director (smart-framing prototype).

NEW file — face_worker.py is untouched. Where face_worker.py answers "where
is the speaker?", this worker answers "where is EVERYONE, over time?": it
samples a clip segment at a fixed step and returns every detected face with
its box, YuNet confidence and the 5 YuNet landmarks (eyes, nose, mouth
corners) in source pixels, plus a per-sample scene-change score and cut flag
using the same thumbnail-diff heuristic family as face_worker.shot_framing.

Usage: camera_worker.py <video> <start_s> <duration_s> [step_s]

Output (stdout, one JSON object):
  {width, height, fps, detector: "yunet"|"haar",
   samples: [{t, faces: [{x, y, w, h, cx, cy, score, lm|null}], cut, diff}]}
  lm is [re_x, re_y, le_x, le_y, nose_x, nose_y, rm_x, rm_y, lm_x, lm_y]
  (right eye, left eye, nose, right mouth corner, left mouth corner),
  in source pixel coordinates. The JS director derives a lip-motion
  *proxy* from these landmarks — it is not diarization.

If the YuNet model file is absent, falls back to Haar cascades (boxes only,
lm=None) so the pipeline degrades instead of failing.
"""
import json
import os
import sys
import cv2
import numpy as np

if sys.platform == "win32":
    try:
        import ctypes
        ctypes.windll.kernel32.SetPriorityClass(ctypes.windll.kernel32.GetCurrentProcess(), 0x00004000)
    except Exception:
        pass


def make_detector(analysis_w, analysis_h):
    model = os.path.join(os.path.dirname(__file__), "models", "face_detection_yunet_2023mar.onnx")
    if os.path.exists(model):
        return "yunet", cv2.FaceDetectorYN.create(model, "", (analysis_w, analysis_h), 0.65)
    return "haar", None


def haar_faces(cascades, gray):
    found = []
    for cascade, min_neighbors in cascades:
        if cascade.empty():
            continue
        for box in cascade.detectMultiScale(gray, scaleFactor=1.08, minNeighbors=min_neighbors, minSize=(30, 30)):
            x, y, w, h = (int(v) for v in box)
            if not any(abs(x - o[0]) < w * 0.5 and abs(y - o[1]) < h * 0.5 for o in found):
                found.append((x, y, w, h, 0.5, None))
    return found


def main():
    video_path, start_s, duration = sys.argv[1], float(sys.argv[2]), float(sys.argv[3])
    step = float(sys.argv[4]) if len(sys.argv) > 4 else 0.3
    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        print("cannot open video", file=sys.stderr)
        sys.exit(1)
    try:
        width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
        height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
        if not width or not height:
            raise ValueError("cannot decode video dimensions")
        fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
        aw = min(width, 640)
        ah = round(height * aw / width)
        scale = width / aw
        kind, detector = make_detector(aw, ah)
        cascades = []
        if kind == "haar":
            cascades = [
                (cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_alt2.xml"), 2),
                (cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml"), 3),
            ]
        cap.set(cv2.CAP_PROP_POS_MSEC, start_s * 1000.0)
        step_frames = max(1, int(round(fps * step)))
        samples = []
        previous = None
        last_diff = 0.0
        last_cut_t = -1.0
        index = 0
        while True:
            ok = cap.grab()
            if not ok:
                break
            if index % step_frames != 0:
                index += 1
                continue
            ok, frame = cap.retrieve()
            if not ok or frame is None:
                break
            t = index / fps
            if t >= duration:
                break
            small = cv2.resize(frame, (aw, ah), interpolation=cv2.INTER_AREA)
            thumb = cv2.resize(frame, (80, 45), interpolation=cv2.INTER_AREA)
            diff = float(cv2.absdiff(previous, thumb).mean()) if previous is not None else 0.0
            # Same cut heuristic family as shot_framing: a sharp absolute jump
            # that also dwarfs the recent baseline, at most ~4 cuts/second.
            cut = bool(previous is not None and diff > max(24.0, last_diff * 2.5) and t - last_cut_t >= 0.24)
            if cut:
                last_cut_t = t
            faces = []
            if kind == "yunet":
                _, found = detector.detect(small)
                if found is not None:
                    for row in found:
                        x, y, w, h = (float(v) for v in row[:4])
                        lm = [round(float(v) * scale, 1) for v in row[4:14]] if len(row) >= 14 else None
                        faces.append({
                            "x": round(x * scale, 1), "y": round(y * scale, 1),
                            "w": round(w * scale, 1), "h": round(h * scale, 1),
                            "cx": round((x + w / 2) * scale, 1), "cy": round((y + h / 2) * scale, 1),
                            "score": round(float(row[14]), 3) if len(row) > 14 else None,
                            "lm": lm,
                        })
            else:
                gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
                for x, y, w, h, score, _ in haar_faces(cascades, gray):
                    faces.append({
                        "x": round(x * scale, 1), "y": round(y * scale, 1),
                        "w": round(w * scale, 1), "h": round(h * scale, 1),
                        "cx": round((x + w / 2) * scale, 1), "cy": round((y + h / 2) * scale, 1),
                        "score": score, "lm": None,
                    })
            faces.sort(key=lambda f: f["w"] * f["h"], reverse=True)
            samples.append({"t": round(t, 3), "faces": faces[:8], "cut": cut, "diff": round(diff, 2)})
            previous, last_diff = thumb, diff
            index += 1
        if not samples:
            raise ValueError("no frames in requested segment")
        print(json.dumps({"width": width, "height": height, "fps": round(fps, 3),
                          "detector": kind, "samples": samples}))
    finally:
        cap.release()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
