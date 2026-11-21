import cv2
import numpy as np

src = cv2.imread('test_source_frame.jpg')
gray = cv2.cvtColor(src, cv2.COLOR_BGR2GRAY)

# In the stream, the streamer's face is around cx=1049, cy=456 (from earlier find_webcam_bounds: x=846, y=253, w=407, h=407)
# Let's find the webcam rectangle around this face!
# In the stream, the webcam is an inset rectangle with a clear border:
# Let's find the contour / bounding box of the webcam overlay!
# Let's check horizontal gradient (vertical borders) and vertical gradient (horizontal borders):
sobelx = np.abs(cv2.Sobel(gray, cv2.CV_64F, 1, 0, ksize=3))
sobely = np.abs(cv2.Sobel(gray, cv2.CV_64F, 0, 1, ksize=3))

# Near the face (cx=1050, cy=450):
# Search for left border x in [500..850]:
left_border_scores = [np.mean(sobelx[200:600, x]) for x in range(500, 850)]
best_left = 500 + np.argmax(left_border_scores)

# Search for right border x in [1200..1600]:
right_border_scores = [np.mean(sobelx[200:600, x]) for x in range(1200, 1600)]
best_right = 1200 + np.argmax(right_border_scores)

# Search for top border y in [50..250]:
top_border_scores = [np.mean(sobely[y, 600:1400]) for y in range(50, 250)]
best_top = 50 + np.argmax(top_border_scores)

# Search for bottom border y in [550..800]:
bottom_border_scores = [np.mean(sobely[y, 600:1400]) for y in range(550, 800)]
best_bottom = 550 + np.argmax(bottom_border_scores)

print(f"Detected webcam rectangle: x={best_left}..{best_right} (w={best_right-best_left}), y={best_top}..{best_bottom} (h={best_bottom-best_top})")

# Let's save the cropped webcam
cam = src[best_top:best_bottom, best_left:best_right]
cv2.imwrite('exact_webcam_box.jpg', cam)
print("Saved exact_webcam_box.jpg")
