package resource

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var (
	errInvalidBaseURL  = errors.New("invalid base_url")
	errInvalidHostPort = errors.New("resource: allow-list entry must be host:port with a port from 1 to 65535")
)

// baseURLError is every validateBaseURL rejection. Its text is the base_url field message,
// so it never echoes the input, which may carry userinfo.
type baseURLError string

func (e baseURLError) Error() string { return string(e) }
func (e baseURLError) Unwrap() error { return errInvalidBaseURL }

// ErrUnsafeDial is returned by Guard.DialContext for a refused destination.
var ErrUnsafeDial = errors.New("resource: refusing to dial a non-public upstream address")

const (
	maxBaseURLLength = 2048
	resolveTimeout   = 5 * time.Second
	dialTimeout      = 10 * time.Second
)

// resolver is the subset of *net.Resolver that validateBaseURL uses; tests
// substitute a fake so no test touches the network.
type resolver interface {
	LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error)
}

// Guard is the SSRF policy for stored upstream base URLs: https and public addresses only,
// checked at registration and again at dial time. Only TS_UPSTREAM_ALLOW_INSECURE_HOSTS pairs
// (test-only) are exempt. Safe for concurrent use.
type Guard struct {
	allow    map[string]struct{} // canonical host:port, see ParseHostPort
	resolver resolver
}

// Entries ParseHostPort rejects are ignored, so a bad one cannot widen the exemption.
func NewGuard(allowInsecureHosts []string) *Guard {
	g := &Guard{allow: make(map[string]struct{}), resolver: net.DefaultResolver}
	for _, e := range allowInsecureHosts {
		if hp, err := ParseHostPort(e); err == nil {
			g.allow[hp] = struct{}{}
		}
	}
	return g
}

// ParseHostPort returns an exact host:port allow-list entry in canonical form.
func ParseHostPort(s string) (string, error) {
	host, port, err := net.SplitHostPort(s)
	if err != nil {
		return "", errInvalidHostPort
	}
	return canonicalHostPort(host, port)
}

func canonicalHostPort(host, port string) (string, error) {
	if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65535 || strconv.Itoa(n) != port {
		return "", errInvalidHostPort
	}
	host = strings.ToLower(host)
	if addr, err := netip.ParseAddr(host); err == nil {
		if addr.Zone() != "" {
			return "", errInvalidHostPort
		}
		host = addr.String()
	} else if !validHostname(host) {
		return "", errInvalidHostPort
	}
	return net.JoinHostPort(host, port), nil
}

func (g *Guard) exempt(host, port string) bool {
	hp, err := canonicalHostPort(host, port)
	if err != nil {
		return false
	}
	_, ok := g.allow[hp]
	return ok
}

// validateBaseURL normalises a base URL at registration. DNS can change later, so the client
// must also dial through DialContext. A non-nil allowHost also limits the URL to port 443 on a
// host it accepts; an allow-listed host:port is exempt from that too, so tests can stand a mock
// upstream in for a subscription provider's host.
func (g *Guard) validateBaseURL(ctx context.Context, raw string, allowHost func(host string) bool) (string, error) {
	invalid := func(reason string) (string, error) {
		return "", baseURLError(reason)
	}
	if raw == "" || len(raw) > maxBaseURLLength {
		return invalid(fmt.Sprintf("must be 1 to %d characters", maxBaseURLLength))
	}
	// '#' always starts a fragment; '?' always starts a query.
	if strings.ContainsAny(raw, "#?") {
		return invalid("must not contain a query or fragment")
	}
	u, err := url.Parse(raw)
	if err != nil { // the *url.Error would echo the input
		return invalid("is not a valid URL")
	}
	if u.Scheme != "https" && u.Scheme != "http" {
		return invalid("must use https")
	}
	if u.Opaque != "" || u.Host == "" {
		return invalid("must include a host")
	}
	if u.User != nil {
		return invalid("must not contain user information")
	}
	if strings.HasSuffix(u.Host, ":") {
		return invalid("has an invalid port")
	}
	port := u.Port()
	if port == "" && u.Scheme == "https" {
		port = "443"
	} else if port == "" {
		port = "80"
	}
	if _, err := canonicalHostPort(u.Hostname(), port); err != nil {
		return invalid("has an invalid host or port")
	}

	if !g.exempt(u.Hostname(), port) {
		if u.Scheme != "https" {
			return invalid("must use https")
		}
		if allowHost != nil && (port != "443" || !allowHost(strings.ToLower(u.Hostname()))) {
			return invalid("must be on a host this provider kind allows")
		}
		if !g.publicHost(ctx, strings.ToLower(u.Hostname())) {
			return invalid("Use a public https:// address; local or private network addresses can't be used.")
		}
	}

	u.Host = strings.ToLower(u.Host)
	u.Path = strings.TrimRight(u.Path, "/")
	u.RawPath = strings.TrimRight(u.RawPath, "/")
	return u.String(), nil
}

// publicHost reports whether host is, or resolves only to, public addresses. A failed lookup
// counts as not public, so the answer does not reveal internal DNS names. host is already
// validated and lowercase.
func (g *Guard) publicHost(ctx context.Context, host string) bool {
	if addr, err := netip.ParseAddr(host); err == nil {
		return isPublicAddr(addr)
	}
	ctx, cancel := context.WithTimeout(ctx, resolveTimeout)
	defer cancel()
	addrs, err := g.resolver.LookupNetIP(ctx, "ip", host)
	if err != nil || len(addrs) == 0 {
		return false
	}
	for _, a := range addrs {
		if !isPublicAddr(a) {
			return false
		}
	}
	return true
}

// validHostname accepts ASCII DNS names (letters, digits, hyphens, dots; IDNs
// must be punycode). It rejects an all-numeric last label so that forms such as
// "127.1" or "2130706433", which some resolvers read as IPv4, never reach DNS.
func validHostname(h string) bool {
	h = strings.TrimSuffix(h, ".")
	if h == "" || len(h) > 253 {
		return false
	}
	labels := strings.Split(h, ".")
	for _, l := range labels {
		if l == "" || len(l) > 63 || l[0] == '-' || l[len(l)-1] == '-' {
			return false
		}
		for i := 0; i < len(l); i++ {
			c := l[i]
			if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-') {
				return false
			}
		}
	}
	last := labels[len(labels)-1]
	return strings.Trim(last, "0123456789") != "" && !strings.HasPrefix(last, "0x")
}

// DialContext re-checks the resolved address at connect time, which defeats DNS rebinding
// between validateBaseURL and the request. Allow-listed host:port pairs are dialled plainly.
// Use it with http.Transport.Proxy nil (a proxy would be the dialled address) and redirects
// disabled on the http.Client.
func (g *Guard) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	switch network {
	case "tcp", "tcp4", "tcp6":
	default:
		return nil, ErrUnsafeDial
	}
	d := net.Dialer{Timeout: dialTimeout, Control: safeDialControl}
	if host, port, err := net.SplitHostPort(addr); err == nil && g.exempt(host, port) {
		d.Control = nil
	}
	return d.DialContext(ctx, network, addr)
}

// safeDialControl runs after resolution and before connect, once per candidate
// address; network is then always the concrete "tcp4" or "tcp6".
func safeDialControl(network, address string, _ syscall.RawConn) error {
	if network != "tcp4" && network != "tcp6" {
		return ErrUnsafeDial
	}
	ap, err := netip.ParseAddrPort(address)
	if err != nil || !isPublicAddr(ap.Addr()) {
		return ErrUnsafeDial
	}
	return nil
}

var (
	// Non-public IPv4 ranges (IANA special-purpose registry, plus multicast and
	// the reserved/broadcast block).
	blockedIPv4 = []netip.Prefix{
		netip.MustParsePrefix("0.0.0.0/8"),       // "this network", incl. unspecified
		netip.MustParsePrefix("10.0.0.0/8"),      // private
		netip.MustParsePrefix("100.64.0.0/10"),   // CGNAT shared address space
		netip.MustParsePrefix("127.0.0.0/8"),     // loopback
		netip.MustParsePrefix("169.254.0.0/16"),  // link-local, incl. cloud metadata 169.254.169.254
		netip.MustParsePrefix("172.16.0.0/12"),   // private
		netip.MustParsePrefix("192.0.0.0/24"),    // IETF protocol assignments
		netip.MustParsePrefix("192.0.2.0/24"),    // documentation TEST-NET-1
		netip.MustParsePrefix("192.88.99.0/24"),  // deprecated 6to4 relay anycast
		netip.MustParsePrefix("192.168.0.0/16"),  // private
		netip.MustParsePrefix("198.18.0.0/15"),   // benchmarking
		netip.MustParsePrefix("198.51.100.0/24"), // documentation TEST-NET-2
		netip.MustParsePrefix("203.0.113.0/24"),  // documentation TEST-NET-3
		netip.MustParsePrefix("224.0.0.0/4"),     // multicast
		netip.MustParsePrefix("240.0.0.0/4"),     // reserved, incl. broadcast 255.255.255.255
	}

	// IPv6 is allow-listed to global unicast 2000::/3, which already excludes
	// ::, ::1, IPv4-compatible ::/96, SIIT ::ffff:0:0:0/96, discard 100::/64,
	// local-use NAT64 64:ff9b:1::/48, ULA fc00::/7, link-local fe80::/10,
	// site-local fec0::/10 and multicast ff00::/8. These are then carved out of it.
	globalUnicastIPv6 = netip.MustParsePrefix("2000::/3")
	blockedIPv6       = []netip.Prefix{
		netip.MustParsePrefix("2001::/23"),     // IETF protocol assignments: Teredo 2001::/32, benchmarking, ORCHID
		netip.MustParsePrefix("2001:db8::/32"), // documentation
		netip.MustParsePrefix("3fff::/20"),     // documentation
	}

	// IPv6 forms that carry an IPv4 destination: judged by the embedded address.
	nat64IPv6  = netip.MustParsePrefix("64:ff9b::/96") // well-known NAT64, IPv4 in the last 32 bits
	sixToFour6 = netip.MustParsePrefix("2002::/16")    // 6to4, IPv4 in bits 16-47
)

// isPublicAddr reports whether a is a globally routable unicast address.
// IPv4-mapped IPv6 (::ffff:a.b.c.d) is judged as the IPv4 address it maps.
func isPublicAddr(a netip.Addr) bool {
	if !a.IsValid() || a.Zone() != "" {
		return false
	}
	a = a.Unmap()
	if a.Is4() {
		return !inAnyPrefix(a, blockedIPv4)
	}
	b := a.As16()
	switch {
	case nat64IPv6.Contains(a):
		return isPublicAddr(netip.AddrFrom4([4]byte(b[12:16])))
	case sixToFour6.Contains(a):
		return isPublicAddr(netip.AddrFrom4([4]byte(b[2:6])))
	}
	return globalUnicastIPv6.Contains(a) && !inAnyPrefix(a, blockedIPv6)
}

func inAnyPrefix(a netip.Addr, prefixes []netip.Prefix) bool {
	for _, p := range prefixes {
		if p.Contains(a) {
			return true
		}
	}
	return false
}
