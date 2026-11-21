import cv2
import numpy as np

src = cv2.imread('test_source_frame.jpg')
h, w, _ = src.shape

# Let's find the face in src that corresponds to the streamer!
# In match_top.py, the streamer face in exported was w=431.
# In src, where is this streamer face?
gray = cv2.cvtColor(src, cv2.COLOR_BGR2GRAY)
face_cascade = cv2.CascadeClassifier(cv2.data.haarcascades + 'haarcascade_frontalface_default.xml')
faces = face_cascade.detectMultiScale(gray, 1.05, 3)

for (x, y, fw, fh) in faces:
    print(f"Face in src: x={x}, y={y}, w={fw}, h={fh}")
    # Let's crop a window around this face
    # If the streamer webcam has borders, let's detect the dark border around the webcam!
