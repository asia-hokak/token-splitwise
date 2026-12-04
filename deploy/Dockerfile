# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183

FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS dashboard
WORKDIR /build

# Manifests first, so a source-only change reuses the install layer.
COPY package.json bun.lock ./
COPY src/sdk/package.json ./src/sdk/
COPY src/dashboard/package.json ./src/dashboard/
RUN --mount=type=cache,target=/root/.bun/install/cache bun install --frozen-lockfile

COPY src/sdk/ ./src/sdk/
COPY src/dashboard/ ./src/dashboard/
# --bun runs Vite on Bun even where Node is installed; its output differs under Node.
RUN bun --bun run --cwd src/dashboard build

FROM golang:1.27.4@sha256:6c84d962396dfb090cedb41e7ec9e9f979888641bb159a317a2bcb11c4f99bd5 AS server
WORKDIR /build/server

COPY src/server/go.mod src/server/go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download

COPY src/server/ ./
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/server ./cmd/server

# No HEALTHCHECK in the image: compose.yaml runs `/app/server healthcheck`.
FROM gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5

COPY --from=server /out/server /app/server
COPY --from=dashboard /build/src/dashboard/dist /app/dashboard
COPY --chmod=a=rX LICENSE THIRD_PARTY_NOTICES.md /app/licenses/

ENV TS_DASHBOARD_DIR=/app/dashboard
# All interfaces inside the container; host exposure is decided by the published port.
ENV TS_HTTP_ADDR=0.0.0.0:8080

USER nonroot:nonroot
EXPOSE 8080
ENTRYPOINT ["/app/server"]
