FROM node:22-alpine AS media
# Build once for this architecture. Only the executables and matching
# sources cross into the runtime image.
RUN --mount=type=bind,source=deploy/build-ffmpeg.sh,target=/build-ffmpeg.sh sh /build-ffmpeg.sh

FROM node:22-alpine AS build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-alpine

RUN apk add --no-cache x264-libs
COPY --from=media /out/ /usr/local/

WORKDIR /app
ARG SOURCE_SHA=dev
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY server ./server
COPY src ./src
# A checkout created under umask 077 would otherwise leave root-only sources.
RUN chmod -R a+rX package.json dist server src \
    && mkdir cache && chown 65532:65532 cache
USER 65532:65532

ENV NODE_ENV=production
ENV SERVE_FRONTEND=true
ENV APP_VERSION=$SOURCE_SHA
LABEL org.opencontainers.image.revision=$SOURCE_SHA
LABEL dev.benzhang.teslacam-replay.origin-policy="2"
EXPOSE 3001

CMD ["node", "--import", "tsx/esm", "server/index.ts"]
