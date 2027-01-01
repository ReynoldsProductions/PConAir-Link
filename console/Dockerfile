# pcl-console — one runtime npm dependency (openid-client, for SSO), installed from the lockfile; everything else is Node built-ins.
# Base pinned by tag + digest (node:24-alpine = v24.22.3 at build time 2026-11-24). Keep the tag: a bare digest lets Dependabot swap the image variant (Alpine -> Debian) and break apk.
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
WORKDIR /app
# ffprobe/ffmpeg validate and thumbnail uploaded placeholder images (distro package, no GPU use).
USER root
RUN apk add --no-cache ffmpeg && mkdir -p /media && chown node:node /media
COPY package.json package-lock.json ./
# Exact versions from the lockfile, no dev deps, no install scripts; the npm cache is dropped from the layer.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY src ./src
COPY public ./public
COPY assets/default-slate.png ./assets/default-slate.png
ENV NODE_ENV=production PORT=3020
USER node
EXPOSE 3020
HEALTHCHECK --interval=30s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:3020/healthz >/dev/null || exit 1
CMD ["node", "src/server.js"]
