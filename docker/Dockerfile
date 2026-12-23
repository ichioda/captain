# The image that the installer builds from the released package (scripts/release.mjs packs
# this file beside dist/). The Dockerfile at the root builds the same thing from source
# and explains the choice of packages.
FROM node:22-trixie-slim

WORKDIR /app
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y \
    sway wayvnc dbus openssl ca-certificates fonts-liberation novnc websockify \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/patchright
RUN npx patchright install --with-deps chromium && rm -rf /var/lib/apt/lists/*

COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
COPY dist ./dist

ENV XDG_RUNTIME_DIR=/tmp/xdg \
    WAYLAND_DISPLAY=wayland-1 \
    XDG_SESSION_TYPE=wayland \
    CAPTAIN_BROWSER_ARGS=--ozone-platform=wayland \
    CAPTAIN_HEADLESS=false
ENTRYPOINT ["/entrypoint.sh"]
