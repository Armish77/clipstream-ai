import cv2

# Let's check where the streamer's face was in test_source_frame.jpg
# We know from find_webcam_bounds:
# Face in src: x=846, y=253, w=407, h=407
# Let's crop x=800..1300, y=200..700
src = cv2.imread('test_source_frame.jpg')
face_crop = src[200:750, 800:1350]
cv2.imwrite('face_crop_source.jpg', face_crop)
print("Saved face_crop_source.jpg")
