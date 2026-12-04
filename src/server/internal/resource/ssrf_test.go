package resource

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
)

// fakeResolver answers from a fixed table; unknown hosts fail like NXDOMAIN.
// It records lookups so tests can assert DNS was or was not consulted.
type fakeResolver struct {
	records map[string][]string
	lookups []string
}

func (f *fakeResolver) LookupNetIP(_ context.Context, _, host string) ([]netip.Addr, error) {
	f.lookups = append(f.lookups, host)
	raw, ok := f.records[host]
	if !ok {
		return nil, errors.New("no such host")
	}
	addrs := make([]netip.Addr, len(raw))
	for i, s := range raw {
		addrs[i] = netip.MustParseAddr(s)
	}
	return addrs, nil
}

func testGuard(r resolver, allow ...string) *Guard {
	g := NewGuard(allow)
	g.resolver = r
	return g
}

// blockedAddrs covers every non-public range the guard must refuse.
var blockedAddrs = []string{
	"0.0.0.0", "0.1.2.3", // this network / unspecified
	"10.0.0.1", "10.255.255.255", // RFC 1918
	"100.64.0.1", "100.127.255.254", // CGNAT
	"127.0.0.1", "127.255.255.254", // loopback
	"169.254.169.254", "169.254.0.1", // link-local, cloud metadata
	"172.16.0.1", "172.31.255.255", // RFC 1918
	"192.0.0.8",                // IETF protocol assignments
	"192.0.2.1",                // TEST-NET-1
	"192.88.99.1",              // 6to4 relay anycast
	"192.168.1.1",              // RFC 1918
	"198.18.0.1", "198.19.0.1", // benchmarking
	"198.51.100.1",                 // TEST-NET-2
	"203.0.113.1",                  // TEST-NET-3
	"224.0.0.1", "239.255.255.250", // multicast
	"240.0.0.1", "255.255.255.255", // reserved, broadcast
	"::", "::1", // unspecified, loopback
	"::ffff:127.0.0.1",         // IPv4-mapped loopback
	"::ffff:169.254.169.254",   // IPv4-mapped metadata
	"::ffff:10.0.0.1",          // IPv4-mapped private
	"::127.0.0.1", "::8.8.8.8", // deprecated IPv4-compatible
	"::ffff:0:7f00:1",                // SIIT IPv4-translated
	"64:ff9b::127.0.0.1",             // NAT64 embedding loopback
	"64:ff9b::a9fe:a9fe",             // NAT64 embedding metadata
	"64:ff9b:1::8.8.8.8",             // local-use NAT64
	"2002:7f00:1::1",                 // 6to4 embedding loopback
	"2002:a9fe:a9fe::1",              // 6to4 embedding metadata
	"2001::1", "2001:0:4136:e378::1", // Teredo
	"2001:2::1",               // benchmarking
	"2001:db8::1",             // documentation
	"3fff::1",                 // documentation
	"100::1",                  // discard-only
	"fc00::1", "fd12:3456::1", // unique local
	"fe80::1", // link-local
	"fec0::1", // deprecated site-local
	"ff02::1", // multicast
}

var publicAddrs = []string{
	"8.8.8.8", "1.1.1.1", "104.18.0.1", "100.63.255.255", "100.128.0.1", "172.32.0.1",
	"2606:4700::1111", "2001:4860:4860::8888", "64:ff9b::8.8.8.8", "2002:808:808::1",
	"::ffff:8.8.8.8",
}

func TestIsPublicAddr(t *testing.T) {
	for _, s := range blockedAddrs {
		if isPublicAddr(netip.MustParseAddr(s)) {
			t.Errorf("isPublicAddr(%s) = true, want false", s)
		}
	}
	for _, s := range publicAddrs {
		if !isPublicAddr(netip.MustParseAddr(s)) {
			t.Errorf("isPublicAddr(%s) = false, want true", s)
		}
	}
	if isPublicAddr(netip.Addr{}) {
		t.Error("zero Addr is public")
	}
	if isPublicAddr(netip.MustParseAddr("2606:4700::1111%eth0")) {
		t.Error("zoned address is public")
	}
}

func literalHost(addr string) string {
	if strings.Contains(addr, ":") {
		return "[" + addr + "]"
	}
	return addr
}

func TestValidateBaseURLRejectsBlockedIPLiterals(t *testing.T) {
	r := &fakeResolver{}
	for _, a := range blockedAddrs {
		raw := "https://" + literalHost(a) + "/v1"
		if got, err := testGuard(r).validateBaseURL(t.Context(), raw, nil); !errors.Is(err, errInvalidBaseURL) {
			t.Errorf("%s: got %q, %v; want ErrInvalidBaseURL", raw, got, err)
		}
	}
	if len(r.lookups) != 0 {
		t.Errorf("IP literals were sent to DNS: %v", r.lookups)
	}
}

func TestValidateBaseURLRejectsHostsResolvingToBlockedAddrs(t *testing.T) {
	for _, a := range blockedAddrs {
		r := &fakeResolver{records: map[string][]string{"evil.example.com": {a}}}
		if _, err := testGuard(r).validateBaseURL(t.Context(), "https://evil.example.com/v1", nil); !errors.Is(err, errInvalidBaseURL) {
			t.Errorf("resolves to %s: err = %v, want ErrInvalidBaseURL", a, err)
		}
	}
}

func TestValidateBaseURLRejects(t *testing.T) {
	r := &fakeResolver{records: map[string][]string{
		"api.example.com":    {"8.8.8.8"},
		"mixed.example.com":  {"8.8.8.8", "2606:4700::1111", "10.0.0.1"},
		"mixed6.example.com": {"8.8.8.8", "::1"},
		"empty.example.com":  {},
		"localhost":          {"127.0.0.1"},
		// Numeric forms must be refused before DNS, even if a resolver would
		// answer them with a public address.
		"127.1":      {"8.8.8.8"},
		"2130706433": {"8.8.8.8"},
		"0x7f000001": {"8.8.8.8"},
		"0177.0.0.1": {"8.8.8.8"},
	}}
	tests := []struct{ name, raw string }{
		{"empty", ""},
		{"too long", "https://api.example.com/" + strings.Repeat("a", maxBaseURLLength)},
		{"http", "http://api.example.com/v1"},
		{"uppercase HTTP", "HTTP://api.example.com/v1"},
		{"ftp", "ftp://api.example.com"},
		{"no scheme", "api.example.com/v1"},
		{"scheme relative", "//api.example.com/v1"},
		{"opaque", "https:api.example.com"},
		{"no host", "https:///v1"},
		{"userinfo", "https://user:pass@api.example.com/v1"},
		{"user only", "https://user@api.example.com/v1"},
		{"empty userinfo", "https://@api.example.com/v1"},
		{"query", "https://api.example.com/v1?x=1"},
		{"empty query", "https://api.example.com/v1?"},
		{"fragment", "https://api.example.com/v1#frag"},
		{"empty fragment", "https://api.example.com/v1#"},
		{"port zero", "https://api.example.com:0/v1"},
		{"port too large", "https://api.example.com:65536/v1"},
		{"empty port", "https://api.example.com:/v1"},
		{"non-numeric port", "https://api.example.com:https/v1"},
		{"mixed public and private resolution", "https://mixed.example.com/v1"},
		{"mixed public and loopback v6 resolution", "https://mixed6.example.com/v1"},
		{"empty resolution", "https://empty.example.com/v1"},
		{"resolution failure", "https://nxdomain.example.com/v1"},
		{"localhost", "https://localhost/v1"},
		{"short-form IPv4", "https://127.1/v1"},
		{"decimal IPv4", "https://2130706433/v1"},
		{"hex IPv4", "https://0x7f000001/v1"},
		{"octal IPv4", "https://0177.0.0.1/v1"},
		{"zoned IPv6", "https://[fe80::1%25eth0]/v1"},
		{"underscore host", "https://api_x.example.com/v1"},
		{"leading hyphen label", "https://-api.example.com/v1"},
		{"unicode host", "https://аpi.example.com/v1"},
		{"space in host", "https://api example.com/v1"},
		{"backslash host", `https://api.example.com\@10.0.0.1/v1`},
		{"control character", "https://api.example.com/v1\n"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := testGuard(r).validateBaseURL(t.Context(), tt.raw, nil)
			if !errors.Is(err, errInvalidBaseURL) {
				t.Fatalf("got %q, %v; want ErrInvalidBaseURL", got, err)
			}
			if tt.raw != "" && strings.Contains(err.Error(), tt.raw) {
				t.Fatalf("error echoes the input: %v", err)
			}
		})
	}
}

func TestValidateBaseURLFieldMessages(t *testing.T) {
	const notPublic = "Use a public https:// address; local or private network addresses can't be used."
	r := &fakeResolver{records: map[string][]string{"api.example.com": {"8.8.8.8"}, "db.corp.example": {"10.0.0.5"}}}
	for raw, want := range map[string]string{
		"https://api.example.com/v1?x=1":  "must not contain a query or fragment",
		"https://api.example.com:0/v1":    "has an invalid host or port",
		"https://api.example.com:/v1":     "has an invalid port",
		"ftp://api.example.com/v1":        "must use https",
		"http://api.example.com/v1":       "must use https",
		"https:///v1":                     "must include a host",
		"https://user@api.example.com/v1": "must not contain user information",
		"https://10.0.0.1/v1":             notPublic,
		"https://169.254.169.254/latest":  notPublic,
		"https://db.corp.example/v1":      notPublic,
		"https://nothing.corp.example/v1": notPublic,
		"https://api.example.com/v1\n":    "is not a valid URL",
	} {
		_, err := testGuard(r).validateBaseURL(t.Context(), raw, nil)
		if !errors.Is(err, errInvalidBaseURL) || err.Error() != want {
			t.Errorf("%q: err = %v, want %q", raw, err, want)
		}
	}
}

func TestValidateBaseURLErrorDoesNotEchoUserinfo(t *testing.T) {
	_, err := testGuard(&fakeResolver{}).validateBaseURL(t.Context(), "https://user:s3cr3t-synthetic@api.example.com", nil)
	if err == nil || strings.Contains(err.Error(), "s3cr3t-synthetic") {
		t.Fatalf("err = %v", err)
	}
}

func TestValidateBaseURLAcceptsAndNormalises(t *testing.T) {
	r := &fakeResolver{records: map[string][]string{
		"api.example.com":     {"8.8.8.8", "2606:4700::1111"},
		"llm.example.org":     {"1.1.1.1"},
		"llm.example.org.":    {"1.1.1.1"},
		"xn--80ak6aa92e.com":  {"1.1.1.1"},
		"api-2.example.co.uk": {"2001:4860:4860::8888"},
		"64.example.com":      {"104.18.0.1"},
	}}
	tests := []struct{ raw, want string }{
		{"https://api.example.com/v1", "https://api.example.com/v1"},
		{"https://api.example.com/v1/", "https://api.example.com/v1"},
		{"https://api.example.com/v1///", "https://api.example.com/v1"},
		{"https://api.example.com", "https://api.example.com"},
		{"https://api.example.com/", "https://api.example.com"},
		{"HTTPS://API.Example.COM/V1", "https://api.example.com/V1"},
		{"https://api.example.com:8443/openai/v1", "https://api.example.com:8443/openai/v1"},
		{"https://llm.example.org./v1", "https://llm.example.org./v1"},
		{"https://xn--80ak6aa92e.com/v1", "https://xn--80ak6aa92e.com/v1"},
		{"https://api-2.example.co.uk/v1", "https://api-2.example.co.uk/v1"},
		{"https://64.example.com/v1", "https://64.example.com/v1"},
		{"https://8.8.8.8/v1", "https://8.8.8.8/v1"},
		{"https://[2606:4700::1111]:443/v1/", "https://[2606:4700::1111]:443/v1"},
		{"https://api.example.com/a%2Fb/", "https://api.example.com/a%2Fb"},
	}
	for _, tt := range tests {
		got, err := testGuard(r).validateBaseURL(t.Context(), tt.raw, nil)
		if err != nil || got != tt.want {
			t.Errorf("ValidateBaseURL(%q) = %q, %v; want %q", tt.raw, got, err, tt.want)
		}
	}
}

func TestGuardDialContextRefusesLoopback(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler()) // listens on 127.0.0.1
	defer srv.Close()
	addr := srv.Listener.Addr().String()

	for _, network := range []string{"tcp", "tcp4"} {
		conn, err := NewGuard(nil).DialContext(t.Context(), network, addr)
		if err == nil {
			conn.Close()
			t.Fatalf("%s dial to %s succeeded, want refusal", network, addr)
		}
		if !errors.Is(err, ErrUnsafeDial) {
			t.Fatalf("%s dial: err = %v, want ErrUnsafeDial", network, err)
		}
	}
}

func TestGuardDialContextRefusesNonTCP(t *testing.T) {
	for _, network := range []string{"udp", "udp4", "ip4:icmp", "unix", ""} {
		if _, err := NewGuard(nil).DialContext(t.Context(), network, "8.8.8.8:53"); !errors.Is(err, ErrUnsafeDial) {
			t.Errorf("network %q: err = %v, want ErrUnsafeDial", network, err)
		}
	}
}

func TestSafeDialControl(t *testing.T) {
	tests := []struct {
		network, address string
		ok               bool
	}{
		{"tcp4", "8.8.8.8:443", true},
		{"tcp6", "[2606:4700::1111]:443", true},
		{"tcp4", "127.0.0.1:443", false},
		{"tcp4", "169.254.169.254:80", false},
		{"tcp6", "[::1]:443", false},
		{"tcp6", "[::ffff:127.0.0.1]:443", false},
		{"tcp6", "[fe80::1%eth0]:443", false},
		{"udp4", "8.8.8.8:53", false},
		{"tcp", "8.8.8.8:443", false},
		{"tcp4", "not-an-address", false},
	}
	for _, tt := range tests {
		err := safeDialControl(tt.network, tt.address, nil)
		if (err == nil) != tt.ok {
			t.Errorf("safeDialControl(%s, %s) = %v, want ok=%v", tt.network, tt.address, err, tt.ok)
		}
	}
}

func TestParseHostPort(t *testing.T) {
	ok := map[string]string{
		"127.0.0.1:8080":        "127.0.0.1:8080",
		"localhost:8443":        "localhost:8443",
		"Mock-Upstream:9000":    "mock-upstream:9000",
		"[::1]:8443":            "[::1]:8443",
		"[0:0::1]:8443":         "[::1]:8443",
		"api.example.com:65535": "api.example.com:65535",
	}
	for in, want := range ok {
		if got, err := ParseHostPort(in); err != nil || got != want {
			t.Errorf("ParseHostPort(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	for _, in := range []string{
		"", "localhost", "localhost:", ":8080", "localhost:0", "localhost:65536", "localhost:http",
		"localhost:08080", "*.example.com:443", "10.0.0.0/8:443", "127.0.0.1", "[fe80::1%eth0]:443",
		"http://localhost:8080", "user@localhost:8080", "under_score:80", "127.1:80",
	} {
		if got, err := ParseHostPort(in); !errors.Is(err, errInvalidHostPort) {
			t.Errorf("ParseHostPort(%q) = %q, %v; want errInvalidHostPort", in, got, err)
		}
	}
}

func TestGuardAllowListIsExactHostPort(t *testing.T) {
	r := &fakeResolver{records: map[string][]string{
		"mock-upstream":   {"172.18.0.5"},
		"api.example.com": {"10.0.0.7"},
	}}
	g := testGuard(r, "127.0.0.1:8443", "Mock-Upstream:80", "[::1]:9000", "invalid-entry", "*:443")

	accept := map[string]string{
		"http://127.0.0.1:8443/v1/":        "http://127.0.0.1:8443/v1",
		"https://127.0.0.1:8443/v1":        "https://127.0.0.1:8443/v1",
		"http://mock-upstream/v1":          "http://mock-upstream/v1", // default port 80 filled in
		"http://MOCK-UPSTREAM:80/openai/":  "http://mock-upstream:80/openai",
		"http://[::1]:9000":                "http://[::1]:9000",
		"http://[0:0:0:0:0:0:0:1]:9000/v1": "http://[0:0:0:0:0:0:0:1]:9000/v1",
	}
	for raw, want := range accept {
		if got, err := g.validateBaseURL(t.Context(), raw, nil); err != nil || got != want {
			t.Errorf("ValidateBaseURL(%q) = %q, %v; want %q", raw, got, err, want)
		}
	}

	reject := []string{
		"http://127.0.0.1:8444/v1",         // same host, other port
		"http://127.0.0.1/v1",              // same host, default port 80
		"https://127.0.0.1/v1",             // same host, default port 443
		"https://mock-upstream/v1",         // listed for port 80 only; 443 is not exempt
		"http://localhost:8443/v1",         // a different name for the same address
		"http://[::1]:8443/v1",             // other host, listed port
		"http://api.example.com/v1",        // other hosts keep the https rule
		"https://api.example.com/v1",       // and the public-address rule
		"https://169.254.169.254/latest",   // and the metadata block
		"http://user@127.0.0.1:8443/v1",    // userinfo still rejected
		"http://127.0.0.1:8443/v1?x=1",     // query still rejected
		"ftp://127.0.0.1:8443/v1",          // only http and https
		"http://invalid-entry/v1",          // a malformed entry matches nothing
		"https://anything.example.com:443", // nor does a wildcard
	}
	for _, raw := range reject {
		if got, err := g.validateBaseURL(t.Context(), raw, nil); !errors.Is(err, errInvalidBaseURL) {
			t.Errorf("ValidateBaseURL(%q) = %q, %v; want ErrInvalidBaseURL", raw, got, err)
		}
	}
}

func TestGuardDialContextAllowList(t *testing.T) {
	listed := httptest.NewServer(http.NotFoundHandler()) // 127.0.0.1:<random>
	defer listed.Close()
	other := httptest.NewServer(http.NotFoundHandler())
	defer other.Close()
	listedAddr := listed.Listener.Addr().String()
	g := NewGuard([]string{listedAddr})

	conn, err := g.DialContext(t.Context(), "tcp", listedAddr)
	if err != nil {
		t.Fatalf("dial allow-listed %s: %v", listedAddr, err)
	}
	conn.Close()

	if conn, err := g.DialContext(t.Context(), "tcp", other.Listener.Addr().String()); !errors.Is(err, ErrUnsafeDial) {
		if conn != nil {
			conn.Close()
		}
		t.Fatalf("dial non-listed loopback: err = %v, want ErrUnsafeDial", err)
	}
	if _, err := g.DialContext(t.Context(), "udp", listedAddr); !errors.Is(err, ErrUnsafeDial) {
		t.Fatalf("udp to allow-listed address: err = %v, want ErrUnsafeDial", err)
	}
}

func TestGuardAllowListThroughHTTPClient(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusTeapot)
	}))
	defer upstream.Close()
	g := NewGuard([]string{upstream.Listener.Addr().String()})
	base, err := g.validateBaseURL(t.Context(), upstream.URL+"/v1/", nil)
	if err != nil {
		t.Fatalf("ValidateBaseURL: %v", err)
	}
	client := &http.Client{Transport: &http.Transport{Proxy: nil, DialContext: g.DialContext}}
	resp, err := client.Get(base + "/chat/completions")
	if err != nil {
		t.Fatalf("GET via guard: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusTeapot {
		t.Fatalf("status = %d, want 418", resp.StatusCode)
	}

	blocked := &http.Client{Transport: &http.Transport{Proxy: nil, DialContext: NewGuard(nil).DialContext}}
	if resp, err := blocked.Get(base + "/chat/completions"); err == nil {
		resp.Body.Close()
		t.Fatal("GET to loopback without allow-list succeeded")
	}
}

func TestValidateBaseURLDoesNotRevealInternalDNS(t *testing.T) {
	g := testGuard(&fakeResolver{records: map[string][]string{"db.corp.example": {"10.0.0.5"}}})
	_, internal := g.validateBaseURL(t.Context(), "https://db.corp.example/v1", nil)
	_, missing := g.validateBaseURL(t.Context(), "https://nothing.corp.example/v1", nil)
	if internal == nil || missing == nil || internal.Error() != missing.Error() {
		t.Fatalf("internal name: %v; unresolvable name: %v; want the same error", internal, missing)
	}
}
