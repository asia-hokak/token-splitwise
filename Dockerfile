# syntax=docker/dockerfile:1

FROM oven/bun:1.4.5 AS dashboard
WORKDIR /build

# Bracket globs: a glob matching nothing is a no-op in BuildKit COPY; a missing plain path fails.
COPY package.json bun.loc[k] ./
COPY src/package[s] ./src/packages/

RUN mkdir -p /out/dashboard \
 && if [ -f src/packages/dashboard/package.json ]; then \
      bun install --frozen-lockfile \
      && bun run --cwd src/packages/dashboard build \
      && cp -a src/packages/dashboard/dist/. /out/dashboard/; \
    else \
      echo "src/packages/dashboard not present: shipping an empty dashboard directory"; \
    fi

FROM golang:1.27 AS server
WORKDIR /build/server

COPY src/server/go.mod src/server/go.su[m] ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download

COPY src/server/ ./
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/server ./cmd/server

# No HEALTHCHECK: distroless has no shell to run one (see deploy/README.md, Known gaps).
FROM gcr.io/distroless/static-debian13:nonroot

COPY --from=server /out/server /app/server
COPY --from=dashboard /out/dashboard /app/dashboard

ENV TS_DASHBOARD_DIR=/app/dashboard
# All interfaces inside the container; host exposure is decided by the published port.
ENV TS_HTTP_ADDR=0.0.0.0:8080

USER nonroot:nonroot
EXPOSE 8080
ENTRYPOINT ["/app/server"]
