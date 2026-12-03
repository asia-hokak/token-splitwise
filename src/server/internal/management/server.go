package management

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

const shutdownTimeout = 15 * time.Second

func Run(ctx context.Context) error {
	cfg, err := LoadConfig(os.Getenv)
	if err != nil {
		return fmt.Errorf("invalid configuration:\n%w", err)
	}
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: cfg.LogLevel})))
	if len(cfg.UpstreamAllowInsecureHosts) > 0 {
		slog.Warn("test-only upstream exception is active: these hosts may be reached over plain http on private addresses; never use this in a shared deployment",
			"variable", "TS_UPSTREAM_ALLOW_INSECURE_HOSTS", "hosts", cfg.UpstreamAllowInsecureHosts)
	}

	pool, err := storage.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer pool.Close()
	if err := storage.Migrate(ctx, pool); err != nil {
		return err
	}

	deps := &handlerDeps{
		allowedOrigins: map[string]bool{},
		tls:            cfg.TLS(),
		pool:           pool,
		limiters:       map[api.RateLimit]*limiter{},
	}
	for _, o := range cfg.AllowedOrigins {
		deps.allowedOrigins[o] = true
	}
	for kind, p := range defaultLimits {
		deps.limiters[kind] = newLimiter(p, time.Now)
	}
	if cfg.DashboardDir != "" {
		root, err := os.OpenRoot(cfg.DashboardDir)
		if err != nil {
			return errors.New("TS_DASHBOARD_DIR: cannot open the dashboard directory")
		}
		defer root.Close()
		deps.dashboard = root.FS()
	}

	handler, err := newHandler(deps, wire(cfg, pool, deps))
	if err != nil {
		return err
	}
	return serve(ctx, cfg, handler)
}

// wire is the one place domains are assembled: authenticators onto deps, routes returned.
func wire(_ Config, _ *pgxpool.Pool, _ *handlerDeps) []api.Route {
	return []api.Route{healthRoute}
}

func serve(ctx context.Context, cfg Config, handler http.Handler) error {
	srv := &http.Server{
		Addr:              cfg.HTTPAddr,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    64 << 10,
		// No Read/WriteTimeout: they would cut off SSE and streaming proxy responses.
		TLSConfig: &tls.Config{MinVersion: tls.VersionTLS12},
		ErrorLog:  slog.NewLogLogger(slog.Default().Handler(), slog.LevelWarn),
	}

	errCh := make(chan error, 1)
	go func() {
		scheme := "http"
		if cfg.TLS() {
			scheme = "https"
		}
		slog.Info("server listening", "addr", cfg.HTTPAddr, "scheme", scheme)
		var err error
		if cfg.TLS() {
			err = srv.ListenAndServeTLS(cfg.TLSCertFile, cfg.TLSKeyFile)
		} else {
			err = srv.ListenAndServe()
		}
		errCh <- err
	}()

	select {
	case err := <-errCh:
		return err
	case <-ctx.Done():
	}
	slog.Info("shutdown requested")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		return fmt.Errorf("graceful shutdown: %w", err)
	}
	if err := <-errCh; err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	slog.Info("shutdown complete")
	return nil
}
