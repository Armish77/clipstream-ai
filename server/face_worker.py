"""Sample subject/face locations in a clip for a subject-aware vertical crop."""
import json
import os
import subprocess
import sys
import cv2
import numpy as np

if os.environ.get('LOW_MEMORY') == '1':
    cv2.setNumThreads(1)

if sys.platform == "win32":
    try:
        import ctypes
        ctypes.windll.kernel32.SetPriorityClass(ctypes.windll.kernel32.GetCurrentProcess(), 0x00004000)  # BELOW_NORMAL_PRIORITY_CLASS
    except Exception:
        pass


def read_frames_ffmpeg(video_path, start_s, duration, step=2.0, limit=5):
    """Fallback frame reader using ffmpeg pipe when cv2.VideoCapture cannot open container."""
    frames = []
    # Probe dimensions
    cmd_probe = ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,r_frame_rate", "-of", "json", video_path]
    try:
        p = subprocess.run(cmd_probe, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=10)
        info = json.loads(p.stdout).get("streams", [{}])[0]
        width = int(info.get("width") or 1920)
        height = int(info.get("height") or 1080)
    except Exception:
        width, height = 1920, 1080

    t = start_s
    while t <= start_s + duration + 0.1 and len(frames) < limit:
        cmd = ["ffmpeg", "-y", "-ss", str(max(0, t)), "-i", video_path, "-vframes", "1", "-f", "image2pipe", "-vcodec", "mjpeg", "-"]
        try:
            res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10)
            if len(res.stdout) > 1000:
                arr = np.frombuffer(res.stdout, dtype=np.uint8)
                img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
                if img is not None:
                    frames.append((round(t - start_s, 2), img))
        except Exception:
            pass
        t += step
    return width, height, 30.0, frames


def webcam_panel(frames, width, height):
    """Find a persistent left/right inset using its three visible borders."""
    if not frames:
        return None
    w = min(width, 640)
    h = round(height * w / width)
    stack = np.stack([cv2.resize(frame, (w, h), interpolation=cv2.INTER_AREA)
                      for _, frame in frames]).astype(np.int16)
    model = os.path.join(os.path.dirname(__file__), "models", "face_detection_yunet_2023mar.onnx")
    detector = cv2.FaceDetectorYN.create(model, "", (w, h), 0.65)
    faces = []
    for frame in stack.astype(np.uint8):
        _, found = detector.detect(frame)
        faces.append([] if found is None else [tuple(box) for box in found[:, :4]])
    if not any(faces):
        return None
    # Score only edges that survive changes in the game behind the webcam.
    dx = np.median(np.abs(np.diff(stack, axis=2)).mean(axis=3), axis=0)
    dy = np.median(np.abs(np.diff(stack, axis=1)).mean(axis=3), axis=0)
    horizontal = np.pad(dy.cumsum(axis=1), ((0, 0), (1, 0)))
    vertical = np.pad(dx.cumsum(axis=0), ((1, 0), (0, 0)))
    best = None
    for right in (False, True):
        for bw in range(max(24, w // 9), w // 3):
            x = w - bw if right else 0
            edge = x - 1 if right else bw - 1
            rows = (horizontal[:, x + bw - 2] - horizontal[:, x + 2]) / (bw - 4)
            # Validate the whole face plus headroom, not just a point on
            # the cheek. Interior edges (glasses, shelf, chair) can be
            # sharper than the true inset border in dark gameplay.
            contained = [[(max(0, fy - 0.45 * fh), min(h, fy + 0.90 * fh))
                          for fx, fy, fw, fh in detected
                          if x <= max(0, fx - 0.15 * fw) and x + bw >= min(w, fx + 1.15 * fw)
                          and bw >= 2.6 * fw] for detected in faces]
            # Strong horizontal transitions and the outer frame bounds.
            peaks = np.argsort(rows)[-32:] + 1
            bounds = np.unique(np.r_[0, peaks, h])
            for top in bounds[:-1]:
                bottoms = bounds[(bounds > top + bw / 2.15) & (bounds < top + bw / 1.12)]
                if not len(bottoms):
                    continue
                side = (vertical[bottoms - 2, edge] - vertical[top + 2, edge]) / (bottoms - top - 4)
                lower = rows[np.minimum(bottoms - 1, h - 2)]
                upper = rows[max(0, top - 1)]
                # At an image boundary only the other two borders are visible.
                lower = np.where(bottoms == h, side, lower)
                upper = side if top == 0 else upper
                scores = np.cbrt(side * upper * lower) * np.minimum(1, np.minimum(side, np.minimum(upper, lower)) / 8)
                support = np.zeros(len(bottoms))
                for candidates in contained:
                    required = min((chin for brow, chin in candidates if top <= brow), default=h + 1)
                    support += bottoms >= required
                scores = np.where(support >= min(2, len(frames)), scores * (bw / w) ** 0.5 * support / len(frames), 0)
                j = int(np.argmax(scores))
                if best is None or scores[j] > best[0]:
                    best = (scores[j], x, int(top), bw, int(bottoms[j] - top))
    if best is None or best[0] < 4:
        return None
    _, x, y, bw, bh = best
    return dict(x=round(x * width / w), y=round(y * height / h),
                w=round(bw * width / w), h=round(bh * height / h))


def shot_framing(video_path, start, duration):
    """Choose one composition per source shot, in clip-relative seconds."""
    cap = cv2.VideoCapture(video_path)
    try:
        width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
        height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
        if not width or not height:
            raise ValueError("Cannot decode VOD for shot composition")
        w = min(width, 640)
        h = round(height * w / width)
        model = os.path.join(os.path.dirname(__file__), "models", "face_detection_yunet_2023mar.onnx")
        detector = cv2.FaceDetectorYN.create(model, "", (w, h), 0.65)
        crop = h * 9 / 16
        shots = []
        subjects = []
        multi_spans = []

        def finish_shot():
            # Prefer a window that consistently contains whole faces. Where two
            # nearby people both fit, the shared composition wins. If two people
            # in the same frame are wider than the 9:16 crop, mark zoomOut=True
            # so only those required shots zoom out to keep both people visible.
            center = w / 2
            zoom_out = False
            span_w = crop
            # A single incidental detection should not widen an entire long shot.
            if multi_spans and (len(multi_spans) >= 2 or len(subjects) <= 4):
                med_left = float(np.median([s[0] for s in multi_spans]))
                med_right = float(np.median([s[1] for s in multi_spans]))
                needed = med_right - med_left
                if needed > crop * 0.98:
                    zoom_out = True
                    center = max(0.0, min(float(w), (med_left + med_right) / 2.0))
                    span_w = min(float(w), max(crop, needed * 1.15))
            if not zoom_out and subjects:
                def score(candidate):
                    return sum(size * size * max(0, 1 - abs(candidate - x) / crop * 0.35)
                               for x, size in subjects
                               if abs(candidate - x) + min(size, crop * 0.9) / 2 <= crop / 2)
                # The objective is piecewise linear between face centers and fit limits.
                # Evaluate the adjacent integers at those breakpoints.
                candidates = {0, w-1}
                for x, size in subjects:
                    radius = (crop - min(size, crop * .9)) / 2
                    for point in (x - radius, x, x + radius):
                        candidates.update((int(np.floor(point)), int(np.ceil(point))))
                best_c = max(sorted(c for c in candidates if 0 <= c < w), key=score)
                if score(best_c) > 0:
                    center = best_c
                else:
                    # Fallback to largest face instead of wall/edge when face is huge
                    center = max(subjects, key=lambda s: s[1])[0]
            shots.append({
                "t": round(shot_start, 5),
                "cx": round(center * width / w, 1),
                "zoomOut": zoom_out,
                "spanW": round(span_w * width / w, 1)
            })

        cap.set(cv2.CAP_PROP_POS_MSEC, start * 1000)
        fps = cap.get(cv2.CAP_PROP_FPS) or 30
        step_frames = max(1, int(round(fps / 6)))
        shot_start = next_sample = last_diff = 0
        previous = None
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
            thumb = cv2.resize(frame, (80, 45), interpolation=cv2.INTER_AREA)
            diff = cv2.absdiff(previous, thumb).mean() if previous is not None else 0
            if diff > max(24, last_diff * 2.5) and t - shot_start >= 0.24:
                finish_shot()
                subjects.clear()
                multi_spans.clear()
                shot_start = next_sample = t
            if t >= next_sample:
                _, faces = detector.detect(cv2.resize(frame, (w, h), interpolation=cv2.INTER_AREA))
                if faces is not None:
                    f_list = [(float(x + fw / 2), float(fw)) for x, _, fw, _ in faces[:, :4]]
                    subjects.extend(f_list)
                    if len(f_list) >= 2:
                        max_fw = max(s[1] for s in f_list)
                        prominent = [s for s in f_list if s[1] >= max_fw * 0.6]
                        if len(prominent) >= 2:
                            left = max(0.0, min(s[0] - s[1] * 0.9 for s in prominent))
                            right = min(float(w), max(s[0] + s[1] * 0.9 for s in prominent))
                            multi_spans.append((left, right))
                next_sample = t + 0.35
            previous, last_diff = thumb, diff
            index += 1
        if not index:
            raise ValueError("No frames in requested VOD segment")
        finish_shot()
        return {"width": width, "height": height, "fps": fps, "shots": shots}
    finally:
        cap.release()


def main():
    video_path, start_s, duration = sys.argv[1], float(sys.argv[2]), float(sys.argv[3])
    if sys.argv[4:5] == ["shot"]:
        print(json.dumps(shot_framing(video_path, start_s, duration)))
        return
    front = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")
    alt2 = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_alt2.xml")
    alt = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_alt.xml")
    profile = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_profileface.xml")
    upper = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_upperbody.xml")

    vod = len(sys.argv) > 4 and sys.argv[4] == "vod"
    webcam = len(sys.argv) > 4 and sys.argv[4] == "webcam"
    sample_limit = 40 if vod else 9 if webcam else 6
    step = max(0.35, duration / (sample_limit - 1)) if vod or webcam else 2.0
    raw_frames = []
    width, height, fps = 1920, 1080, 30.0

    cap = cv2.VideoCapture(video_path)
    if cap.isOpened():
        width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)) or 1920
        height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)) or 1080
        fps = cap.get(cv2.CAP_PROP_FPS) or 25.0
        frame_gap = max(1, int(round(step * fps)))
        cap.set(cv2.CAP_PROP_POS_MSEC, start_s * 1000.0)
        t = 0.0
        while t <= duration + 0.001 and len(raw_frames) < sample_limit:
            ok, frame = cap.read()
            if not ok or frame is None:
                break
            if vod or webcam:
                small_w = min(width, 640)
                frame = cv2.resize(frame, (small_w, round(height * small_w / width)), interpolation=cv2.INTER_AREA)
            raw_frames.append((round(t, 2), frame))
            for _ in range(frame_gap - 1):
                if not cap.grab():
                    break
            t += step
        cap.release()

    if not raw_frames:
        width, height, fps, raw_frames = read_frames_ffmpeg(video_path, start_s, duration, step, sample_limit)

    if webcam:
        panel = webcam_panel(raw_frames, width, height)
        print(json.dumps({"width": width, "height": height, "panel": panel}))
        return

    samples = []
    previous = None
    for cur_t, frame in raw_frames:
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        
        scale = width / gray.shape[1]
        shot = cv2.resize(gray, (32, 18), interpolation=cv2.INTER_AREA)
        cut = previous is not None and cv2.mean(cv2.absdiff(shot, previous))[0] > 30
        previous = shot
        # Run alt2 first (best for glasses/beards/headbands), then alt, then front
        found = []
        if not alt2.empty():
            for box in alt2.detectMultiScale(gray, scaleFactor=1.05, minNeighbors=2, minSize=(35, 35)):
                found.append(box)
        if not alt.empty():
            for box in alt.detectMultiScale(gray, scaleFactor=1.05, minNeighbors=2, minSize=(35, 35)):
                if not any(abs(int(box[0]) - int(other[0])) < int(box[2] * 0.5) and abs(int(box[1]) - int(other[1])) < int(box[3] * 0.5) for other in found):
                    found.append(box)
        if not front.empty():
            for box in front.detectMultiScale(gray, scaleFactor=1.05, minNeighbors=3, minSize=(35, 35)):
                if not any(abs(int(box[0]) - int(other[0])) < int(box[2] * 0.5) and abs(int(box[1]) - int(other[1])) < int(box[3] * 0.5) for other in found):
                    found.append(box)
        if not profile.empty():
            for box in profile.detectMultiScale(gray, scaleFactor=1.05, minNeighbors=3, minSize=(35, 35)):
                if not any(abs(int(box[0]) - int(other[0])) < int(box[2] * 0.5) and abs(int(box[1]) - int(other[1])) < int(box[3] * 0.5) for other in found):
                    found.append(box)
                
        if not found and not upper.empty():
            body_boxes = upper.detectMultiScale(gray, scaleFactor=1.1, minNeighbors=3, minSize=(45, 45))
            for bx, by, bw, bh in body_boxes:
                found.append((bx + int(bw * 0.15), by, int(bw * 0.7), int(bh * 0.45)))

        faces = []
        for x, y, w, h in found:
            x, y, w, h = (v * scale for v in (x, y, w, h))
            fx = x + w / 2.0
            fy = y + h / 2.0
            fw = float(w)
            fh = float(h)
            # Corner/edge check: webcams reside in corners (x < 35% or x > 65%)
            is_edge = (fx < width * 0.35 or fx > width * 0.65) and (fy < height * 0.42 or fy > height * 0.45)
            # Streamer faces are close to camera (w >= 65px), in-game pedestrians are small
            is_streamer_size = (fw >= 65.0 and fw <= 220.0)
            score = (fw * fh) * (30.0 if (is_edge and is_streamer_size) else (5.0 if is_edge else 0.5))
            if vod:
                score = fw * fh
            faces.append({"cx": round(fx, 1), "cy": round(fy, 1), "w": round(fw, 1), "h": round(fh, 1), "score": float(score)})
        
        if faces:
            faces.sort(key=lambda f: f["score"], reverse=True)
            
        samples.append({"t": cur_t, "faces": faces[:4], "cut": cut})
        if not vod and len([s for s in samples if s["faces"]]) >= 4:
            break

    print(json.dumps({"width": width, "height": height, "fps": fps, "samples": samples}))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
