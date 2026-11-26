FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
ENV PYTHONUNBUFFERED=1

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    git \
    python3 \
    python3-pip \
    python3-opencv \
    ca-certificates \
    fonts-dejavu-core \
    && ln -sf /usr/bin/python3 /usr/bin/python \
    && rm -rf /var/lib/apt/lists/*

ENV CLIPSTREAM_PYTHON=/usr/bin/python3

RUN pip3 install --no-cache-dir --break-system-packages --upgrade --pre \
    "yt-dlp[default]" \
    yt-dlp-ejs \
    bgutil-ytdlp-pot-provider \
    numpy \
    opencv-python-headless

RUN git clone --depth 1 https://github.com/Brainicism/bgutil-ytdlp-pot-provider.git /opt/bgutil \
    && cd /opt/bgutil/server \
    && npm ci --no-audit --no-fund \
    && npx tsc \
    && npm prune --omit=dev

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev || npm install --omit=dev

COPY . .

RUN mkdir -p /app/data /app/public/exports /app/downloads

ENV PORT=7860
EXPOSE 7860

CMD ["node", "server/index.js"]
