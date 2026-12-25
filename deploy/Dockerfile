# SPDX-License-Identifier: AGPL-3.0-or-later
FROM oven/bun:1.4.4-alpine AS builder
WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile --production || bun install --production
COPY tsconfig.json ./
COPY src ./src
RUN bun build --compile src/index.ts --outfile /app/nanofluxer

FROM alpine:3.21
RUN apk add --no-cache libstdc++ libgcc ca-certificates tzdata ffmpeg
WORKDIR /var/lib/nanofluxer
COPY --from=builder /app/nanofluxer /usr/local/bin/nanofluxer
EXPOSE 18080
ENV NANOFLUXER_HOST=0.0.0.0 \
    NANOFLUXER_PORT=18080 \
    NANOFLUXER_DB_PATH=/var/lib/nanofluxer/nanofluxer.db \
    NANOFLUXER_MEDIA_DIR=/var/lib/nanofluxer/media
VOLUME ["/var/lib/nanofluxer"]
ENTRYPOINT ["/usr/local/bin/nanofluxer"]
CMD ["serve"]
