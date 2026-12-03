# syntax=docker/dockerfile:1
#
# Token Splitwise server image: one static Go binary plus the compiled dashboard.
# Build: docker build -t token-splitwise .    Run: see compose.yaml and deploy/README.md.

# ---- Stage A: dashboard (Vite build via Bun) -----------------------------------------------
FROM oven/bun:1.4.5 AS dashboard
WORKDIR /build

# src/packages/ and bun.lock may not exist yet. A bracket glob that matches nothing is a no-op in
# BuildKit COPY, whereas a plain missing path fails the build; package.json always exists.
COPY package.json bun.loc[k] ./
COPY src/package[s] ./src/packages/

# Without src/packages/dashboard the image still builds and ships an empty dashboard directory;
# the server keeps serving its API. Once the package exists the build is mandatory and any
# failure (including a stale lockfile) fails the image build.
RUN mkdir -p /out/dashboard \
 && if [ -f src/packages/dashboard/package.json ]; then \
      bun install --frozen-lockfile \
      && bun run --cwd src/packages/dashboard build \
      && cp -a src/packages/dashboard/dist/. /out/dashboard/; \
    else \
      echo "src/packages/dashboard not present: shipping an empty dashboard directory"; \
    fi

# ---- Stage B: server (static Go binary) ----------------------------------------------------
FROM golang:1.27 AS server
WORKDIR /build/server

COPY src/server/go.mod src/server/go.su[m] ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download

COPY src/server/ ./
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/server ./cmd/server

# ---- Final: distroless static, nonroot -----------------------------------------------------
# No shell, no package manager, uid/gid 65532. It cannot run a HEALTHCHECK command, so the
# image declares none; see deploy/README.md for the probe the server needs to grow.
FROM gcr.io/distroless/static-debian13:nonroot

COPY --from=server /out/server /app/server
COPY --from=dashboard /out/dashboard /app/dashboard

# Fixed location of the compiled dashboard (proposal: the server reads this to serve it).
ENV TS_DASHBOARD_DIR=/app/dashboard
# Inside a container the server must listen on all interfaces; publishing is restricted by
# Compose (127.0.0.1 by default), not by the bind address.
ENV TS_HTTP_ADDR=0.0.0.0:8080

USER nonroot:nonroot
EXPOSE 8080
ENTRYPOINT ["/app/server"]
