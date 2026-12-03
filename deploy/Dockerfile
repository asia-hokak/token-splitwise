# syntax=docker/dockerfile:1

FROM oven/bun:1.4.5 AS dashboard
WORKDIR /build

COPY package.json bun.lock ./
COPY src/sdk/ ./src/sdk/
COPY src/dashboard/ ./src/dashboard/
RUN bun install --frozen-lockfile && bun run --cwd src/dashboard build

FROM golang:1.27 AS server
WORKDIR /build/server

COPY src/server/go.mod src/server/go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download

COPY src/server/ ./
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/server ./cmd/server

# No HEALTHCHECK: distroless has no shell to run one (see deploy/README.md, Known gaps).
FROM gcr.io/distroless/static-debian13:nonroot

COPY --from=server /out/server /app/server
COPY --from=dashboard /build/src/dashboard/dist /app/dashboard

ENV TS_DASHBOARD_DIR=/app/dashboard
# All interfaces inside the container; host exposure is decided by the published port.
ENV TS_HTTP_ADDR=0.0.0.0:8080

USER nonroot:nonroot
EXPOSE 8080
ENTRYPOINT ["/app/server"]
