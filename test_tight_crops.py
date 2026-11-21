import cv2

src = cv2.imread('test_source_frame.jpg')
h, w, _ = src.shape

# Face is at x=846, y=253, w=407, h=407
cx = 846 + 407 // 2 # 1049
cy = 253 + 407 // 2 # 456

# Test multipliers: 1.3, 1.4, 1.5, 1.6
for mult in [1.3, 1.4, 1.5, 1.6]:
    boxW = int(407 * mult)
    boxH = int(boxW * 960 / 1080)
    # Center on face cx and cy
    # cy - boxH * 0.40 puts eyes at ~35-40% from top of the top frame (perfect framing)
    bx = max(0, min(w - boxW, cx - boxW // 2))
    by = max(0, min(h - boxH, int(cy - boxH * 0.40)))
    crop = src[by:by+boxH, bx:bx+boxW]
    scaled = cv2.resize(crop, (1080, 960), interpolation=cv2.INTER_LANCZOS4)
    cv2.imwrite(f'perfect_face_{mult}.jpg', scaled)
    print(f"mult={mult}: bx={bx}, by={by}, boxW={boxW}, boxH={boxH}")
