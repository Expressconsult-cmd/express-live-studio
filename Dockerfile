FROM node:20-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg chromium fonts-liberation fonts-noto-color-emoji && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY . .
RUN mkdir -p /app/data && chown node:node /app/data
ENV PORT=3000
ENV CHROMIUM_PATH=/usr/bin/chromium
ENV CHROMIUM_NO_SANDBOX=1
EXPOSE 3000
USER node
CMD ["node","server.js"]
