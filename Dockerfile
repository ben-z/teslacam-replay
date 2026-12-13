FROM node:22-alpine AS build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-alpine

RUN apk add --no-cache ffmpeg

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
