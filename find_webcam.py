import cv2
import numpy as np

img = cv2.imread('test_source_frame.jpg')
h, w, _ = img.shape
print(f"Image shape: {w}x{h}")

# Let's save a thumbnail or check the brightness/edges in the corners
# Usually webcam is in top-left, top-right, bottom-left, or bottom-right
# In the user uploaded image (media_1795249746025_39438526.jpg):
# The streamer is wearing glasses, headband, dark hair, blue/black shirt with white chest.
# Behind him is a chair and room wardrobe.
# In the original stream, where is this webcam box located?
