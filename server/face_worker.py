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
    step = 2.0  # Sample every 2.0s to minimize CPU load and prevent fan spin
    t = 0.0
    frame_gap = max(1, int(round(step * fps)))
    cap.set(cv2.CAP_PROP_POS_MSEC, start_s * 1000.0)

    while t <= duration + 0.001:
        ok, frame = cap.read()
        if not ok:
            break
        scale = min(1.0, 720.0 / max(frame.shape[1], 1))
        small = cv2.resize(frame, None, fx=scale, fy=scale) if scale < 1 else frame
        gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
        clahe = cv2.createCLAHE(clipLimit=3.0, tileGridSize=(8, 8))
        cl = clahe.apply(gray)
        
        found = list(front.detectMultiScale(cl, scaleFactor=1.05, minNeighbors=3, minSize=(25, 25)))
        for box in profile.detectMultiScale(cl, scaleFactor=1.05, minNeighbors=3, minSize=(25, 25)):
            if not any(abs(int(box[0]) - int(other[0])) < int(box[2] * 0.5) and abs(int(box[1]) - int(other[1])) < int(box[3] * 0.5) for other in found):
                found.append(box)
                
        # If no face found in high contrast, fallback to upper body
        if not found and not upper.empty():
            body_boxes = upper.detectMultiScale(gray, scaleFactor=1.1, minNeighbors=3, minSize=(40, 40))
            for bx, by, bw, bh in body_boxes:
                found.append((bx + int(bw * 0.15), by, int(bw * 0.7), int(bh * 0.45)))

        faces = []
        for x, y, w, h in found:
            factor = 1.0 / scale
            fx = (x + w / 2) * factor
            fy = (y + h / 2) * factor
            fw = w * factor
            fh = h * factor
            # Webcams reside in corners/edges: x < 38% or x > 62%
            is_edge = (fx < width * 0.38 or fx > width * 0.62)
            # Edge webcam faces get massive priority over in-game background characters
            score = (fw * fh) * (15.0 if is_edge else 1.0)
            faces.append({"cx": round(fx, 1), "cy": round(fy, 1), "w": round(fw, 1), "h": round(fh, 1), "score": float(score)})
        
        if faces:
            # Sort by score descending (highest priority to edge streamer webcam)
            faces.sort(key=lambda f: f["score"], reverse=True)
            
        samples.append({"t": round(t, 3), "faces": faces[:4]})
        # Early exit if we have at least 4 solid face samples (streamer cam is stationary)
        if len([s for s in samples if s["faces"]]) >= 4:
            break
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
