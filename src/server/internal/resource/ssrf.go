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
	// ErrInvalidBaseURL wraps every ValidateBaseURL rejection. The wrapped message
	// says which rule failed and never echoes the input, which may carry userinfo.
	ErrInvalidBaseURL = errors.New("invalid base_url")
	// ErrInvalidHostPort means an allow-list entry is not an exact host:port.
	ErrInvalidHostPort = errors.New("resource: allow-list entry must be host:port with a port from 1 to 65535")
)

// ErrUnsafeDial is returned by Guard.DialContext for a refused destination.
var ErrUnsafeDial = errors.New("resource: refusing to dial a non-public upstream address")

const (
	maxBaseURLLength = 2048
	resolveTimeout   = 5 * time.Second
	dialTimeout      = 10 * time.Second
)

// resolver is the subset of *net.Resolver that ValidateBaseURL uses; tests
// substitute a fake so no test touches the network.
type resolver interface {
	LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error)
}

// Guard is the SSRF policy for openai_compatible upstreams. It is safe for
// concurrent use.
//
// By default an upstream must be https and resolve only to public addresses,
// both when its base URL is registered and again for the address actually
// dialled. The only exceptions are the exact host:port pairs the operator lists
// in TS_UPSTREAM_ALLOW_INSECURE_HOSTS (test-only; empty in any shared
// deployment): those may use http and any address, and are dialled plainly.
type Guard struct {
	allow    map[string]struct{} // canonical host:port, see ParseHostPort
	resolver resolver
}

// NewGuard returns a Guard that exempts exactly the given host:port pairs.
// Validate each entry with ParseHostPort first; an entry it rejects never
// matches anything, so a bad entry cannot widen the exemption.
func NewGuard(allowInsecureHosts []string) *Guard {
	g := &Guard{allow: make(map[string]struct{}), resolver: net.DefaultResolver}
	for _, e := range allowInsecureHosts {
		if hp, err := ParseHostPort(e); err == nil {
			g.allow[hp] = struct{}{}
		}
	}
	return g
}

// ParseHostPort validates an exact "host:port" allow-list entry and returns its
// canonical form: lowercase host, IPv6 in brackets, numeric port 1-65535. The
// host is an IP address without zone or a DNS name; no wildcards, no CIDR.
func ParseHostPort(s string) (string, error) {
	host, port, err := net.SplitHostPort(s)
	if err != nil {
		return "", ErrInvalidHostPort
	}
	return canonicalHostPort(host, port)
}

func canonicalHostPort(host, port string) (string, error) {
	if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65535 || strconv.Itoa(n) != port {
		return "", ErrInvalidHostPort
	}
	host = strings.ToLower(host)
	if addr, err := netip.ParseAddr(host); err == nil {
		if addr.Zone() != "" {
			return "", ErrInvalidHostPort
		}
		host = addr.String()
	} else if !validHostname(host) {
		return "", ErrInvalidHostPort
	}
	return net.JoinHostPort(host, port), nil
}

// exempt reports whether host:port is on the operator's allow-list.
func (g *Guard) exempt(host, port string) bool {
	hp, err := canonicalHostPort(host, port)
	if err != nil {
		return false
	}
	_, ok := g.allow[hp]
	return ok
}

// ValidateBaseURL checks a user-supplied openai_compatible base URL, the API
// root the proxy appends /chat/completions to, and returns it normalised:
// lowercase host, path kept, trailing slash removed. The URL must have a host
// and no userinfo, query or fragment. Unless its host:port is allow-listed it
// must be https and the host must be a public IP literal or a DNS name whose
// every A/AAAA record is public.
//
// This is a registration-time check only: DNS can change afterwards, so the
// outbound client must also dial through DialContext.
func (g *Guard) ValidateBaseURL(ctx context.Context, raw string) (string, error) {
	invalid := func(reason string) (string, error) {
		return "", fmt.Errorf("%w: %s", ErrInvalidBaseURL, reason)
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
		if err := g.checkPublicHost(ctx, strings.ToLower(u.Hostname())); err != nil {
			return invalid(err.Error())
		}
	}

	u.Host = strings.ToLower(u.Host)
	u.Path = strings.TrimRight(u.Path, "/")
	u.RawPath = strings.TrimRight(u.RawPath, "/")
	return u.String(), nil
}

// checkPublicHost requires an IP literal to be public, or every address a DNS
// name resolves to. host is already validated and lowercase.
func (g *Guard) checkPublicHost(ctx context.Context, host string) error {
	if addr, err := netip.ParseAddr(host); err == nil {
		if !isPublicAddr(addr) {
			return errors.New("must not point to a private, loopback, link-local or reserved address")
		}
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, resolveTimeout)
	defer cancel()
	// One message for both failures, so the answer does not reveal internal DNS names.
	unusable := errors.New("host name must resolve only to public addresses")
	addrs, err := g.resolver.LookupNetIP(ctx, "ip", host)
	if err != nil || len(addrs) == 0 {
		return unusable
	}
	for _, a := range addrs {
		if !isPublicAddr(a) {
			return unusable
		}
	}
	return nil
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

// DialContext dials TCP for upstream requests. addr is the unresolved host:port
// that http.Transport passes. An allow-listed host:port is dialled plainly;
// anything else is refused unless the address actually being dialled, after
// DNS resolution, is public. That re-check defeats DNS rebinding between
// ValidateBaseURL and the request.
//
// Use it as http.Transport.DialContext for upstream calls, with Proxy set to nil
// (an HTTP proxy would make the proxy, not the upstream, the dialled address)
// and redirects disabled on the http.Client.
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
