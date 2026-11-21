import cv2
import numpy as np

src = cv2.imread('test_source_frame.jpg')
# Let's inspect src around (678, 211)
# Let's see the webcam overlay rectangle:
# In the stream, where does the webcam overlay start and end?
# Let's test a slice:
crop_test = src[100:600, 500:1300]
cv2.imwrite('webcam_slice.jpg', crop_test)

# Let's find the webcam edges by looking at sharp lines around (678, 211):
# In crop_test (500px high, 800px wide):
print("Saved webcam_slice.jpg")
