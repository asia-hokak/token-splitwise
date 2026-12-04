// Package management assembles the server and applies the cross-cutting policy declared in
// the domains' api.Route fields.
package management

import (
	"encoding/base64"
	"errors"
	"log/slog"
	"net"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/proxy"
	"github.com/asia-hokak/token-splitwise/server/internal/resource"
)

const defaultHTTPAddr = "127.0.0.1:8080"

// config holds secrets (DatabaseURL, CredentialKey): never log or format it.
type config struct {
	HTTPAddr       string
	PublicURL      string
	AllowedOrigins []string // includes PublicURL's origin, which the dashboard posts from
	DatabaseURL    string
	CredentialKey  []byte
	LogLevel       slog.Level
	TLSCertFile    string
	TLSKeyFile     string
	DashboardDir   string
	// Test-only: exact host:port pairs exempt from the upstream SSRF rules.
	UpstreamAllowInsecureHosts []string
	UpstreamHeaderTimeout      time.Duration
	UpstreamIdleTimeout        time.Duration
	TrustedProxies             []netip.Prefix
	UpstreamMaxDuration        time.Duration
	// Test-only: replaces every fixed or default upstream base; a loopback host:port that
	// UpstreamAllowInsecureHosts lists.
	UpstreamTestBaseURL string
}

func (c config) tls() bool { return c.TLSCertFile != "" }

// A TLS-terminating proxy serves the https public URL; browsers ignore HSTS over plain http.
func (c config) hsts() bool {
	u, err := url.Parse(c.PublicURL)
	return c.tls() || err == nil && u.Scheme == "https"
}

// loadConfig reports every problem, each naming its variable and never its value.
func loadConfig(getenv func(string) string) (config, error) {
	var errs []error
	bad := func(name, msg string) { errs = append(errs, errors.New(name+": "+msg)) }

	c := config{
		HTTPAddr:     getenv("TS_HTTP_ADDR"),
		DatabaseURL:  getenv("TS_DATABASE_URL"),
		TLSCertFile:  getenv("TS_TLS_CERT_FILE"),
		TLSKeyFile:   getenv("TS_TLS_KEY_FILE"),
		DashboardDir: getenv("TS_DASHBOARD_DIR"),
	}

	if c.HTTPAddr == "" {
		c.HTTPAddr = defaultHTTPAddr
	}
	if _, port, err := net.SplitHostPort(c.HTTPAddr); err != nil || !validPort(port) {
		bad("TS_HTTP_ADDR", "must be host:port")
	}

	publicOrigin, ok := parseOrigin(getenv("TS_PUBLIC_URL"), true)
	if !ok {
		bad("TS_PUBLIC_URL", "required; must be an absolute http or https URL without credentials, query or fragment")
	} else {
		c.PublicURL = getenv("TS_PUBLIC_URL")
		c.AllowedOrigins = append(c.AllowedOrigins, publicOrigin)
	}

	for _, raw := range strings.Split(getenv("TS_ALLOWED_ORIGINS"), ",") {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		origin, ok := parseOrigin(raw, false)
		if !ok {
			bad("TS_ALLOWED_ORIGINS", `each entry must be an exact origin scheme://host[:port] with no path or wildcard`)
			break
		}
		c.AllowedOrigins = append(c.AllowedOrigins, origin)
	}

	if c.DatabaseURL == "" {
		bad("TS_DATABASE_URL", "required")
	}

	key, err := base64.StdEncoding.DecodeString(getenv("TS_CREDENTIAL_ENCRYPTION_KEY"))
	if err != nil || len(key) != 32 {
		bad("TS_CREDENTIAL_ENCRYPTION_KEY", "required; must be standard base64 of exactly 32 bytes (openssl rand -base64 32)")
	} else {
		c.CredentialKey = key
	}

	switch v := getenv("TS_LOG_LEVEL"); v {
	case "", "info":
		c.LogLevel = slog.LevelInfo
	case "debug":
		c.LogLevel = slog.LevelDebug
	case "warn":
		c.LogLevel = slog.LevelWarn
	case "error":
		c.LogLevel = slog.LevelError
	default:
		bad("TS_LOG_LEVEL", "must be one of debug, info, warn, error")
	}

	// Body persistence is not implemented; silently ignoring "true" would mislead the operator.
	switch getenv("TS_PERSIST_REQUEST_BODIES") {
	case "", "false":
	case "true":
		bad("TS_PERSIST_REQUEST_BODIES", "request body persistence is not implemented; unset it or set it to false")
	default:
		bad("TS_PERSIST_REQUEST_BODIES", "must be true or false")
	}

	if raw := getenv("TS_UPSTREAM_ALLOW_INSECURE_HOSTS"); strings.TrimSpace(raw) != "" {
		for _, entry := range strings.Split(raw, ",") {
			entry = strings.TrimSpace(entry)
			hp, err := resource.ParseHostPort(entry)
			if err != nil {
				bad("TS_UPSTREAM_ALLOW_INSECURE_HOSTS", "each entry must be an exact host:port with a port from 1 to 65535; no empty entries, wildcards, CIDR, scheme or path")
				break
			}
			c.UpstreamAllowInsecureHosts = append(c.UpstreamAllowInsecureHosts, hp)
		}
	}

	if raw := getenv("TS_UPSTREAM_TEST_BASE_URL"); raw != "" {
		if why := checkTestBaseURL(raw, c.UpstreamAllowInsecureHosts); why != "" {
			bad("TS_UPSTREAM_TEST_BASE_URL", "test-only; "+why)
		} else {
			c.UpstreamTestBaseURL = raw
		}
	}

	if raw := getenv("TS_TRUSTED_PROXIES"); strings.TrimSpace(raw) != "" {
		for _, entry := range strings.Split(raw, ",") {
			p, ok := parseTrustedProxy(strings.TrimSpace(entry))
			if !ok {
				bad("TS_TRUSTED_PROXIES", "each entry must be an IPv4 or IPv6 address or CIDR prefix; no empty entries, hostnames or ports, and no /0 prefix that trusts every address")
				break
			}
			c.TrustedProxies = append(c.TrustedProxies, p)
		}
	}

	for _, d := range []struct {
		name string
		dst  *time.Duration
		def  time.Duration
	}{
		{"TS_UPSTREAM_HEADER_TIMEOUT", &c.UpstreamHeaderTimeout, proxy.DefaultHeaderTimeout},
		{"TS_UPSTREAM_IDLE_TIMEOUT", &c.UpstreamIdleTimeout, proxy.DefaultIdleTimeout},
		{"TS_UPSTREAM_MAX_DURATION", &c.UpstreamMaxDuration, proxy.DefaultMaxDuration},
	} {
		*d.dst = d.def
		if raw := getenv(d.name); raw != "" {
			if v, err := time.ParseDuration(raw); err == nil && v > 0 {
				*d.dst = v
			} else {
				bad(d.name, "must be a positive Go duration with a unit, such as 5m")
			}
		}
	}

	if (c.TLSCertFile == "") != (c.TLSKeyFile == "") {
		bad("TS_TLS_CERT_FILE", "TS_TLS_CERT_FILE and TS_TLS_KEY_FILE must be set together")
	}

	if len(errs) > 0 {
		return config{}, errors.Join(errs...)
	}
	return c, nil
}

// checkTestBaseURL keeps the base on this machine and inside the SSRF exemption, so it cannot
// send any provider's traffic elsewhere. Never returns url.Parse errors: they contain the value.
func checkTestBaseURL(raw string, allowInsecureHosts []string) string {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.Opaque != "" ||
		u.User != nil || strings.ContainsAny(raw, "?#") {
		return "must be an absolute http or https URL without credentials, query or fragment"
	}
	port := u.Port()
	if port == "" {
		port = map[string]string{"http": "80", "https": "443"}[u.Scheme]
	}
	hp, err := resource.ParseHostPort(net.JoinHostPort(u.Hostname(), port))
	if err != nil || !slices.Contains(allowInsecureHosts, hp) {
		return "its host:port must also be listed in TS_UPSTREAM_ALLOW_INSECURE_HOSTS"
	}
	host := u.Hostname()
	if ip, err := netip.ParseAddr(host); err == nil && ip.Unmap().IsLoopback() || strings.EqualFold(host, "localhost") {
		return ""
	}
	return "its host must be loopback (127.0.0.0/8, ::1 or localhost)"
}

func validPort(s string) bool {
	n, err := strconv.Atoi(s)
	return err == nil && n >= 0 && n <= 65535
}

// parseTrustedProxy keys IPv4-mapped entries as IPv4, as api.ClientIP does addresses.
func parseTrustedProxy(s string) (netip.Prefix, bool) {
	p, err := netip.ParsePrefix(s)
	if err != nil {
		ip, err := netip.ParseAddr(s)
		if err != nil {
			return netip.Prefix{}, false
		}
		ip = ip.WithZone("")
		p = netip.PrefixFrom(ip, ip.BitLen())
	}
	if p.Addr().Is4In6() && p.Bits() >= 96 {
		p = netip.PrefixFrom(p.Addr().Unmap(), p.Bits()-96)
	}
	return p.Masked(), p.Bits() != 0
}

// parseOrigin never surfaces url.Parse errors: their text contains the value.
func parseOrigin(raw string, allowPath bool) (string, bool) {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" ||
		u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Opaque != "" ||
		strings.Contains(u.Host, "*") {
		return "", false
	}
	if !allowPath && u.Path != "" {
		return "", false
	}
	port := u.Port()
	if port != "" && !validPort(port) {
		return "", false
	}
	host := u.Host
	if port == "443" && u.Scheme == "https" || port == "80" && u.Scheme == "http" {
		host = strings.TrimSuffix(host, ":"+port)
	}
	return strings.ToLower(u.Scheme + "://" + host), true
}
