package management

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/accounting/ledger"
	"github.com/asia-hokak/token-splitwise/server/internal/auth"
	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
	"github.com/asia-hokak/token-splitwise/server/internal/proxy"
	"github.com/asia-hokak/token-splitwise/server/internal/resource"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

const shutdownTimeout = 15 * time.Second

// After this, in-flight requests are cancelled so a proxy stream books the usage already
// billed upstream; it must end well inside the stop grace before SIGKILL: 20s under our
// Compose file, 10s for a plain docker run.
const inFlightGrace = 5 * time.Second

func Run(ctx context.Context) error {
	cfg, err := loadConfig(os.Getenv)
	if err != nil {
		return fmt.Errorf("invalid configuration:\n%w", err)
	}
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: cfg.LogLevel})))
	if len(cfg.UpstreamAllowInsecureHosts) > 0 {
		slog.Warn("test-only upstream exception is active: these hosts may be reached over plain http on private addresses; never use this in a shared deployment",
			"variable", "TS_UPSTREAM_ALLOW_INSECURE_HOSTS", "hosts", cfg.UpstreamAllowInsecureHosts)
	}
	if cfg.UpstreamTestBaseURL != "" {
		slog.Warn("test-only upstream base is active: every provider without a stored base_url is called here instead of its real API; never use this in a shared deployment",
			"variable", "TS_UPSTREAM_TEST_BASE_URL", "base_url", cfg.UpstreamTestBaseURL)
	}
	warnPlainHTTPPublicURL(slog.Default(), cfg.PublicURL)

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
		hsts:           cfg.hsts(),
		pool:           pool,
		limiters:       defaultLimiters(),
		trustedProxies: cfg.TrustedProxies,
	}
	for _, o := range cfg.AllowedOrigins {
		deps.allowedOrigins[o] = true
	}
	if cfg.DashboardDir != "" {
		root, err := os.OpenRoot(cfg.DashboardDir)
		if err != nil {
			return errors.New("TS_DASHBOARD_DIR: cannot open the dashboard directory")
		}
		defer root.Close()
		deps.dashboard = root.FS()
	}

	routes, hub, err := wire(ctx, cfg, pool, deps)
	if err != nil {
		return err
	}
	handler, err := newHandler(deps, routes)
	if err != nil {
		return err
	}
	go hub.listen(ctx)
	return serve(ctx, cfg, handler, hub.close)
}

// loadConfig rejects a TS_PUBLIC_URL with userinfo, so its host is safe to log.
func warnPlainHTTPPublicURL(log *slog.Logger, publicURL string) {
	u, err := url.Parse(publicURL)
	if err != nil || u.Scheme != "http" {
		return
	}
	host := u.Hostname()
	if ip := net.ParseIP(host); strings.EqualFold(host, "localhost") || ip != nil && ip.IsLoopback() {
		return
	}
	log.Warn("plain http public URL on a non-loopback host: browsers drop the Secure session cookie, so nobody can sign in; serve it over https",
		"variable", "TS_PUBLIC_URL", "host", host)
}

// Bounds how late an expired share's in-flight requests are cancelled and its parties notified;
// admission already rejects it from ends_at on.
const shareSweepInterval = 2 * time.Second

// Background work it starts stops with ctx.
func wire(ctx context.Context, cfg config, pool *pgxpool.Pool, deps *handlerDeps) ([]api.Route, *eventHub, error) {
	if err := ledger.LoadRateCards(ctx, pool, accounting.AnthropicRateCards()); err != nil {
		return nil, nil, err
	}
	sealer, err := resource.NewSealer(cfg.CredentialKey)
	if err != nil {
		return nil, nil, err
	}
	// One guard for both: the base_url check at provider creation and the proxy's dial-time check.
	guard := resource.NewGuard(cfg.UpstreamAllowInsecureHosts)
	resources := resource.New(pool, sealer, guard)
	// Reservations held by requests that died with the previous process would block shares forever.
	if err := resource.ResetReservations(ctx, pool); err != nil {
		return nil, nil, err
	}
	// Diagnostic only: admission still refuses an unusable credential if this check could not run.
	if err := resources.CheckCredentials(ctx); err != nil {
		slog.ErrorContext(ctx, "startup credential check failed", "err", err)
	}

	authService := auth.New(pool, resources)
	deps.sessionAuth = authService.AuthenticateSession
	deps.proxyKeyAuth = authService.AuthenticateProxyKey

	hub := newEventHub(pool)
	hub.sessionAuth = deps.sessionAuth
	authService.OnSessionsRevoked = hub.endSessions
	routes := []api.Route{healthRoute, hub.route()}
	routes = append(routes, notificationRoutes(pool)...)
	routes = append(routes, auth.Routes(authService)...)
	routes = append(routes, resource.Routes(resources)...)
	ledgerSvc := ledger.New(pool)
	routes = append(routes, ledger.NewHandler(ledgerSvc).Routes()...)

	proxyRoutes, cancelShares := proxy.Routes(ctx, proxy.Deps{
		Pool:          pool,
		Resources:     resources,
		Settle:        resource.Settle,
		StoppedGrants: resources.StoppedGrants,
		Usage:         ledgerSvc,
		RateCard:      rateCard,
		Dial:          guard.DialContext,
		HeaderTimeout: cfg.UpstreamHeaderTimeout,
		IdleTimeout:   cfg.UpstreamIdleTimeout,
		MaxDuration:   cfg.UpstreamMaxDuration,
		TestBaseURL:   cfg.UpstreamTestBaseURL,
	})
	resources.OnSharesStopped = cancelShares
	routes = append(routes, proxyRoutes...)
	// Started only now: the sweeper reads OnSharesStopped.
	go resources.RunSweeper(ctx, shareSweepInterval)
	go runPurge(ctx, pool, purgeInterval)
	return routes, hub, nil
}

func rateCard(ctx context.Context, q storage.Querier, kind, model string, at time.Time) (*accounting.RateCard, error) {
	card, _, err := ledger.LookupRateCard(ctx, q, kind, model, at)
	return card, err
}

func serve(ctx context.Context, cfg config, handler http.Handler, onShutdown func()) error {
	reqCtx, cancelRequests := context.WithCancel(context.WithoutCancel(ctx))
	defer cancelRequests()
	srv := &http.Server{
		Addr:              cfg.HTTPAddr,
		Handler:           handler,
		BaseContext:       func(net.Listener) context.Context { return reqCtx },
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    64 << 10,
		// No Read/WriteTimeout: they would cut off SSE and streaming proxy responses; request
		// bodies get a read deadline per request instead (limitBodyTime).
		TLSConfig: &tls.Config{MinVersion: tls.VersionTLS12},
		ErrorLog:  slog.NewLogLogger(slog.Default().Handler(), slog.LevelWarn),
	}
	srv.RegisterOnShutdown(onShutdown)

	errCh := make(chan error, 1)
	go func() {
		scheme := "http"
		if cfg.tls() {
			scheme = "https"
		}
		slog.Info("server listening", "addr", cfg.HTTPAddr, "scheme", scheme)
		var err error
		if cfg.tls() {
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
	defer time.AfterFunc(inFlightGrace, cancelRequests).Stop()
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
