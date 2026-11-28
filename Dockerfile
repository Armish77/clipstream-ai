FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
ENV PYTHONUNBUFFERED=1

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    python3 \
    python3-pip \
    python3-opencv \
    ca-certificates \
    fonts-noto-core \
    fonts-dejavu-core \
    && ln -sf /usr/bin/python3 /usr/bin/python \
    && rm -rf /var/lib/apt/lists/*

ENV CLIPSTREAM_PYTHON=/usr/bin/python3

RUN pip3 install --no-cache-dir --break-system-packages --upgrade --pre \
    "yt-dlp[default]" \
    yt-dlp-ejs \
    numpy \
    opencv-python-headless

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev || npm install --omit=dev

COPY . .

RUN mkdir -p /app/data /app/public/exports /app/downloads

ENV PORT=7860
EXPOSE 7860

CMD ["node", "server/index.js"]
