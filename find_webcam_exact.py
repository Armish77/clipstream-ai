import cv2
import numpy as np

src = cv2.imread('test_source_frame.jpg')
# Let's inspect test_exported_frame.jpg top half
exp = cv2.imread('test_exported_frame.jpg')
top = exp[0:960, :]

# In top, let's find the black borders of the webcam!
# If we look at row by row and col by col of top:
gray = cv2.cvtColor(top, cv2.COLOR_BGR2GRAY)
print("Top shape:", top.shape)

# Let's find where the dark boundary of the webcam rectangle is in top!
# In the image media_1795249746025_39438526.jpg, the webcam is a rectangle roughly in the middle of the top half!
# Let's find rows/cols with black border or high contrast:
# Let's find the bounding box of the webcam in `top`:
# Inside the webcam is dark room / wardrobe / person. Outside is bright outdoor GTA gameplay!
# Brightness outside the webcam is high (road, sky, dirt: mean > 100).
# Inside the webcam: chair is black (value < 30), wardrobe is dark (value < 40).
# Let's find the exact rectangle of the webcam in top:
thresholded = (gray > 90).astype(np.uint8) # outdoor gameplay is bright
# gameplay is at the borders, webcam is in the center
# Let's find the bounding box of the webcam in `src` directly!
src_gray = cv2.cvtColor(src, cv2.COLOR_BGR2GRAY)
# In src, where is the streamer?
# Let's find where src matches a template from the streamer's face!
template = top[150:400, 350:650] # streamer face from top
res = cv2.matchTemplate(src, template, cv2.TM_CCOEFF_NORMED)
min_val, max_val, min_loc, max_loc = cv2.minMaxLoc(res)
print(f"Template match: max_val={max_val:.3f} at loc={max_loc}")
# max_loc in src is where template was found!
# Since template was top[150:400, 350:650], let's see what scale was used!
