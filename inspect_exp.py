import cv2

# Let's inspect test_exported_frame.jpg to see where the user's exported clip got its top half from!
exp = cv2.imread('test_exported_frame.jpg')
print("Exported shape:", exp.shape)
# Top half is exp[0:960, :]
cv2.imwrite('exported_top_half.jpg', exp[0:960, :])
cv2.imwrite('exported_bottom_half.jpg', exp[960:1920, :])
print("Saved exported_top_half.jpg and exported_bottom_half.jpg")
