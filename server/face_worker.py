"""Sample subject/face locations in a clip for a subject-aware vertical crop."""
import json
import sys

import cv2


def main():
    video_path, start_s, duration = sys.argv[1], float(sys.argv[2]), float(sys.argv[3])
    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        raise RuntimeError("OpenCV could not read the source video.")
    width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    fps = cap.get(cv2.CAP_PROP_FPS) or 25.0
    front = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")
    profile = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_profileface.xml")
    upper = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_upperbody.xml")
    
    samples = []
    step = 0.5  # Sample every 0.5s for smoother subject tracking
    t = 0.0
    frame_gap = max(1, int(round(step * fps)))
    cap.set(cv2.CAP_PROP_POS_MSEC, start_s * 1000.0)
    last_known_cx = width / 2.0

    while t <= duration + 0.001:
        ok, frame = cap.read()
        if not ok:
            break
        scale = min(1.0, 720.0 / max(frame.shape[1], 1))
        small = cv2.resize(frame, None, fx=scale, fy=scale) if scale < 1 else frame
        gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
        gray = cv2.equalizeHist(gray)
        
        found = list(front.detectMultiScale(gray, scaleFactor=1.08, minNeighbors=3, minSize=(20, 20)))
        for box in profile.detectMultiScale(gray, scaleFactor=1.08, minNeighbors=3, minSize=(20, 20)):
            if not any(abs(int(box[0]) - int(other[0])) < int(box[2] * 0.5) and abs(int(box[1]) - int(other[1])) < int(box[3] * 0.5) for other in found):
                found.append(box)
                
        # If no frontal/profile face found, fall back to upper body detection (person turned sideways/back)
        if not found and not upper.empty():
            body_boxes = upper.detectMultiScale(gray, scaleFactor=1.1, minNeighbors=3, minSize=(40, 40))
            for bx, by, bw, bh in body_boxes:
                # Top 40% of upper body is head/face region
                found.append((bx + int(bw * 0.15), by, int(bw * 0.7), int(bh * 0.45)))

        faces = []
        for x, y, w, h in found:
            factor = 1.0 / scale
            faces.append({"cx": round((x + w / 2) * factor, 1), "cy": round((y + h / 2) * factor, 1), "w": round(w * factor, 1), "h": round(h * factor, 1)})
        
        if faces:
            # Sort by proximity to last known speaker position to avoid jumping to background people
            faces.sort(key=lambda face: (abs(face["cx"] - last_known_cx) - face["w"] * face["h"] * 0.001))
            last_known_cx = faces[0]["cx"]
            
        samples.append({"t": round(t, 3), "faces": faces[:4]})
        for _ in range(frame_gap - 1):
            if not cap.grab():
                break
        t += step
    cap.release()
    print(json.dumps({"width": width, "height": height, "fps": fps, "samples": samples}))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
