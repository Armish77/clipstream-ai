import cv2
import numpy as np

src = cv2.imread('test_source_frame.jpg')
h, w, _ = src.shape

# Streamer facecx, cy
# Face in src: x=846, y=253, w=407, h=407
cx = 846 + 407 // 2 # 1049
cy = 253 + 407 // 2 # 456

# Let's crop with multiplier 1.15 to 1.25 around face:
boxW = int(407 * 1.2) # ~488px
boxH = int(boxW * 960 / 1080) # ~433px

bx = max(0, min(w - boxW, cx - boxW // 2))
by = max(0, min(h - boxH, int(cy - boxH * 0.42)))

top_crop = src[by:by+boxH, bx:bx+boxW]
top_scaled = cv2.resize(top_crop, (1080, 960), interpolation=cv2.INTER_LANCZOS4)

# Bottom half: centered gameplay (1080x960)
# In 1920x1080: crop 1080x960 from center
gameplay_w = 1080
gameplay_h = 960
gx = (w - gameplay_w) // 2 # 420
gy = (h - gameplay_h) // 2 # 60
bot_crop = src[gy:gy+gameplay_h, gx:gx+gameplay_w]

# Stack top and bottom (1080x1920)
full_vertical = np.vstack([top_scaled, bot_crop])

# Black divider line at y=956..964
full_vertical[956:964, :] = [0, 0, 0]

cv2.imwrite('perfect_speed_verified.jpg', full_vertical)
print("Saved perfect_speed_verified.jpg successfully!")
