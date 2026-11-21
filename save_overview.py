import cv2

src = cv2.imread('test_source_frame.jpg')
print("src shape:", src.shape)

# Let's see what is at the top-left, top-right, center, bottom of test_source_frame.jpg
# Let's save a downscaled overview of test_source_frame.jpg
cv2.imwrite('overview_source.jpg', cv2.resize(src, (960, 540)))
print("Saved overview_source.jpg")
