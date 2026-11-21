import cv2

img = cv2.imread('test_source_frame.jpg')
gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
face_cascade = cv2.CascadeClassifier(cv2.data.haarcascades + 'haarcascade_frontalface_default.xml')
faces = face_cascade.detectMultiScale(gray, 1.1, 4)
print(f"Faces found: {len(faces)}")
for (x, y, w, h) in faces:
    print(f"Face: x={x}, y={y}, w={w}, h={h}, cx={x+w//2}, cy={y+h//2}")

# Also let's check edges or find rectangles in the top/bottom
# Let's save a crop for each detected face
for i, (x, y, w, h) in enumerate(faces):
    cx = x + w // 2
    cy = y + h // 2
    boxW = int(w * 1.8)
    boxH = int(boxW * 960 / 1080)
    bx = max(0, min(img.shape[1] - boxW, cx - boxW // 2))
    by = max(0, min(img.shape[0] - boxH, int(cy - boxH * 0.40)))
    crop = img[by:by+boxH, bx:bx+boxW]
    crop_scaled = cv2.resize(crop, (1080, 960))
    cv2.imwrite(f'crop_face_{i}.jpg', crop_scaled)
    print(f"Saved crop_face_{i}.jpg: bx={bx}, by={by}, boxW={boxW}, boxH={boxH}")
