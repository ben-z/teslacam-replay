# syntax=docker/dockerfile:1

FROM golang:1.27.3-alpine AS build

WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
# Wrap the pinned gateway's HTTP handler without forking its main program.
# Fail the build if an upstream change removes the integration point.
RUN entry=cmd/gdrive-serve-lite/main.go && \
    gofmt -w -r 'app.Handler() -> withDriveTiming(app.Handler())' "$entry" && \
    grep -Fq 'withDriveTiming(app.Handler())' "$entry" && \
    CGO_ENABLED=0 go test ./cmd/gdrive-serve-lite
RUN CGO_ENABLED=0 GOOS=linux go build \
    -trimpath \
    -ldflags="-s -w" \
    -o /out/gdrive-serve-lite \
    ./cmd/gdrive-serve-lite

FROM gcr.io/distroless/static-debian12:nonroot

ARG SOURCE_SHA=dev
ARG GDRIVE_SOURCE_SHA=dev
LABEL org.opencontainers.image.revision=$SOURCE_SHA
LABEL io.teslacam-replay.gdrive-revision=$GDRIVE_SOURCE_SHA
COPY --from=build /out/gdrive-serve-lite /gdrive-serve-lite
ENTRYPOINT ["/gdrive-serve-lite"]
