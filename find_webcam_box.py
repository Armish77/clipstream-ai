import cv2
import numpy as np

src = cv2.imread('test_source_frame.jpg')
# Where are the edges of the streamer's webcam in test_source_frame.jpg?
# In test_source_frame.jpg, the streamer is at x=846, y=253.
# Let's inspect the bounding box of the webcam overlay in the stream:
# Look at the region around x=600..1400, y=100..800
# The webcam usually has a border or is a rectangular box placed on the stream.
# Let's find vertical and horizontal strong edges:
gray = cv2.cvtColor(src, cv2.COLOR_BGR2GRAY)
edges = cv2.Canny(gray, 50, 150)

# Check edges near the face:
# face is x=846..1253, y=253..660
# Let's see where the webcam box boundaries are:
print("Checking webcam boundary lines...")
# Find horizontal lines above y=253 and below y=660:
for y in range(50, 250, 5):
    # check if there's a strong horizontal line across x=700..1300
    line_energy = np.mean(edges[y, 700:1300])
    if line_energy > 50:
        print(f"Strong top horizontal line at y={y}")

for y in range(660, 900, 5):
    line_energy = np.mean(edges[y, 700:1300])
    if line_energy > 50:
        print(f"Strong bottom horizontal line at y={y}")
