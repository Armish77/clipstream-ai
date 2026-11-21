import cv2
import numpy as np

src = cv2.imread('test_source_frame.jpg')
top = cv2.imread('exported_top_half.jpg')

# The top half in exported was:
# [0:v]crop=w=evenW:h=evenH:x=boxX:y=boxY,scale=1080:960
# Let's find where the streamer face is in src!
gray_src = cv2.cvtColor(src, cv2.COLOR_BGR2GRAY)
# In exported_top_half, let's find the streamer's face
face_cascade = cv2.CascadeClassifier(cv2.data.haarcascades + 'haarcascade_frontalface_default.xml')
top_faces = face_cascade.detectMultiScale(cv2.cvtColor(top, cv2.COLOR_BGR2GRAY), 1.1, 4)
print("Faces in exported top half:", top_faces)
for (tx, ty, tw, th) in top_faces:
    print(f"Top face: x={tx}, y={ty}, w={tw}, h={th}")
    # In exported_top_half (1080x960), the face is at tx, ty, tw, th!
    # Notice how large the face is compared to 1080x960!
    # If the face is only 200px wide in a 1080px wide image, it only occupies 18% of the width!
    # In Speed's video, Speed's face and upper body fill ~70-80% of the width!
