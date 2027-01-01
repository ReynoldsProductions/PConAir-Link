# pcl-console — no npm dependencies; Node built-ins only.
# Base pinned by digest (node:24-alpine = v24.22.3 at build time 2026-11-24).
FROM node@sha256:92161bd46fb90ae229ff170d73c37f231bb152f52d2264b72b8ac5d00c760f21
WORKDIR /app
# ffprobe/ffmpeg validate and thumbnail uploaded placeholder images (distro package, no GPU use).
USER root
RUN apk add --no-cache ffmpeg && mkdir -p /media && chown node:node /media
COPY package.json ./
COPY src ./src
COPY public ./public
COPY assets/default-slate.png ./assets/default-slate.png
ENV NODE_ENV=production PORT=3020
USER node
EXPOSE 3020
HEALTHCHECK --interval=30s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:3020/healthz >/dev/null || exit 1
CMD ["node", "src/server.js"]
