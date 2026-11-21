import cv2
import numpy as np

# In test_source_frame.jpg, where are the borders of the webcam?
# Let's inspect the webcam rectangle in src!
# In mult=1.3: bx=785, by=268, boxW=529, boxH=470
# Let's save a vertical stack with bottom gameplay to see how it looks!
src = cv2.imread('test_source_frame.jpg')
top = cv2.imread('perfect_face_1.4.jpg')

# Bottom half: centered gameplay
# 1920x1080 -> crop to 1080x960:
# (1920 - 1080) // 2 = 420
# (1080 - 960) // 2 = 60
bot = src[60:60+960, 420:420+1080]

stacked = np.vstack([top, bot])
# Add divider line
stacked[956:964, :] = [0, 0, 0]

cv2.imwrite('perfect_speed_layout_1.4.jpg', stacked)
print("Saved perfect_speed_layout_1.4.jpg (1080x1920)")
