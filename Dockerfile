FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
ENV PYTHONUNBUFFERED=1

# OpenCV comes from the pinned wheel below. The distro package was also
# installed here, which duplicated ~90 MB and could shadow the wheel's ABI.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    python3 \
    python3-pip \
    ca-certificates \
    fonts-noto-core \
    fonts-dejavu-core \
    && ln -sf /usr/bin/python3 /usr/bin/python \
    && rm -rf /var/lib/apt/lists/*

ENV CLIPSTREAM_PYTHON=/usr/bin/python3

# Pinned acquisition stack. The previous `--pre` (nightly) line made every image
# build unreproducible: an unrelated nightly could change extraction behaviour
# with no code change or review. Bump deliberately, with an acquisition run.
ARG YT_DLP_VERSION=2026.11.23
ARG YT_DLP_EJS_VERSION=0.8.0
ARG OPENCV_VERSION=4.14.0.94
# numpy 2.5.x requires Python >= 3.12; this image is bookworm-slim, whose
# python3 is 3.11, so 2.5.4 could not install here at all (no cp311 wheel, and
# the source build needs a compiler this image does not carry). 2.4.0 is the
# newest release with a cp311 manylinux wheel and is ABI-compatible with the
# abi3 OpenCV wheel below. Moving to numpy 2.5 requires a >=3.12 base image
# first. Verified against PyPI metadata; the image build itself is still an
# outstanding release gate (no container runtime available).
ARG NUMPY_VERSION=2.4.0

RUN pip3 install --no-cache-dir --break-system-packages \
    "yt-dlp[default]==${YT_DLP_VERSION}" \
    "yt-dlp-ejs==${YT_DLP_EJS_VERSION}" \
    "numpy==${NUMPY_VERSION}" \
    "opencv-python-headless==${OPENCV_VERSION}"

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .
# The web build validates public/index.html and writes dist/; it needs no
# devDependencies, so prod-only installs are sufficient here.
RUN npm run build

RUN mkdir -p /app/data /app/public/exports /app/downloads

ENV PORT=7860 CLIPSTREAM_ASR_BACKEND=groq
EXPOSE 7860

CMD ["node", "server/index.js"]
