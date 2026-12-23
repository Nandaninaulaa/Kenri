package monitor

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	MaxResponseBytes       = 2 << 20 // 2 MB
	MaxRobotsCacheSize     = 256
	MaxValidatorsCacheSize = 1024
	UserAgent              = "KenriSourceMonitor/0.1 (+https://github.com/SynthReaper/Kenri)"
)

var blockedPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),       // RFC 1122 "this network"
	netip.MustParsePrefix("10.0.0.0/8"),      // RFC 1918 private
	netip.MustParsePrefix("100.64.0.0/10"),   // RFC 6598 Carrier-Grade NAT
	netip.MustParsePrefix("127.0.0.0/8"),     // RFC 1122 loopback
	netip.MustParsePrefix("169.254.0.0/16"),  // RFC 3927 link-local
	netip.MustParsePrefix("172.16.0.0/12"),   // RFC 1918 private
	netip.MustParsePrefix("192.0.0.0/24"),    // RFC 6890 IETF protocol
	netip.MustParsePrefix("192.0.2.0/24"),    // RFC 5737 TEST-NET-1
	netip.MustParsePrefix("192.168.0.0/16"),  // RFC 1918 private
	netip.MustParsePrefix("198.18.0.0/15"),   // RFC 2544 benchmarking
	netip.MustParsePrefix("198.51.100.0/24"), // RFC 5737 TEST-NET-2
	netip.MustParsePrefix("203.0.113.0/24"),  // RFC 5737 TEST-NET-3
	netip.MustParsePrefix("224.0.0.0/4"),     // RFC 5771 multicast
	netip.MustParsePrefix("240.0.0.0/4"),     // RFC 1112 reserved (incl. broadcast)
	netip.MustParsePrefix("::/128"),          // IPv6 unspecified
	netip.MustParsePrefix("::1/128"),         // IPv6 loopback
	netip.MustParsePrefix("fc00::/7"),        // RFC 4193 IPv6 ULA
	netip.MustParsePrefix("fe80::/10"),       // RFC 4291 IPv6 link-local
	netip.MustParsePrefix("ff00::/8"),        // RFC 4291 IPv6 multicast
	netip.MustParsePrefix("2001:db8::/32"),   // RFC 3849 IPv6 documentation
}

// Fetcher performs allowlisted, SSRF-safe HTTP fetches of official source pages.
// It caches robots.txt per origin and HTTP validators (ETag /
// Last-Modified) per URL, so repeat checks are cheap conditional GETs.
type Fetcher struct {
	AllowedHosts map[string]bool
	Client       *http.Client
	// RobotsTTL bounds how long a cached robots.txt is reused.
	RobotsTTL time.Duration

	mu         sync.Mutex
	robots     map[string]robotsEntry
	validators map[string]validatorEntry
}

type validatorEntry struct {
	etag         string
	lastModified string
	digest       string
}

// NewFetcher builds a Fetcher with DNS/IP SSRF protections on both initial and redirect hops.
func NewFetcher(allowedHosts []string) *Fetcher {
	allow := make(map[string]bool, len(allowedHosts))
	for _, h := range allowedHosts {
		allow[strings.ToLower(strings.TrimSpace(h))] = true
	}
	f := &Fetcher{AllowedHosts: allow, RobotsTTL: time.Hour, robots: map[string]robotsEntry{}, validators: map[string]validatorEntry{}}
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	tr := &http.Transport{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
			if err != nil {
				return nil, err
			}
			if len(ips) == 0 {
				return nil, fmt.Errorf("no IP addresses for host %s", host)
			}
			var lastErr error
			for _, ip := range ips {
				if isBlockedIP(ip.IP) {
					continue
				}
				conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(ip.IP.String(), port))
				if err == nil {
					return conn, nil
				}
				lastErr = err
			}
			if lastErr != nil {
				return nil, lastErr
			}
			return nil, fmt.Errorf("no reachable public IP for host %s", host)
		},
	}
	f.Client = &http.Client{
		Timeout:   10 * time.Second,
		Transport: tr,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return errors.New("too many redirects")
			}
			return f.validateURL(req.URL)
		},
	}
	return f
}

func isBlockedIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return true
	}
	addr = addr.Unmap()
	if !addr.IsGlobalUnicast() || addr.IsPrivate() || addr.IsLoopback() || addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() || addr.IsMulticast() || addr.IsUnspecified() {
		return true
	}
	for _, prefix := range blockedPrefixes {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

// evictOldest removes one deterministic entry when a cache reaches maxSize.
func evictOldest[V any](cache map[string]V, maxSize int) {
	if maxSize <= 0 || len(cache) < maxSize {
		return
	}
	var victim string
	for k := range cache {
		if victim == "" || k < victim {
			victim = k
		}
	}
	if victim != "" {
		delete(cache, victim)
	}
}

func (f *Fetcher) validateURL(u *url.URL) error {
	if u.Scheme != "https" && u.Scheme != "http" {
		return fmt.Errorf("unsupported scheme %q", u.Scheme)
	}
	host := strings.ToLower(u.Hostname())
	if !f.AllowedHosts[host] {
		return fmt.Errorf("host %q not in allowlist", host)
	}
	if ip := net.ParseIP(host); ip != nil && isBlockedIP(ip) {
		return fmt.Errorf("blocked IP literal %s", host)
	}
	return nil
}

// FetchDigest fetches an allowlisted URL and returns a SHA-256 digest.
// HTML responses are normalized before hashing.
// Non-HTML responses are hashed as raw bytes.

func (f *Fetcher) FetchDigest(ctx context.Context, rawURL string) (string, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return "", err
	}
	if err := f.validateURL(u); err != nil {
		return "", err
	}
	allowed, err := f.CheckRobots(ctx, rawURL)
	if err != nil {
		return "", fmt.Errorf("robots check failed: %w", err)
	}
	if !allowed {
		return "", fmt.Errorf("disallowed by robots.txt")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", UserAgent)
	f.mu.Lock()
	cached, hasCached := f.validators[rawURL]
	f.mu.Unlock()
	if hasCached && cached.digest != "" {
		if cached.etag != "" {
			req.Header.Set("If-None-Match", cached.etag)
		}
		if cached.lastModified != "" {
			req.Header.Set("If-Modified-Since", cached.lastModified)
		}
	}
	resp, err := f.Client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotModified && hasCached && cached.digest != "" {
		return cached.digest, nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("unexpected HTTP status %d", resp.StatusCode)
	}
	body, err := io.ReadAll(
		io.LimitReader(resp.Body, MaxResponseBytes+1),
	)
	if err != nil {
		return "", err
	}

	if len(body) > MaxResponseBytes {
		return "", fmt.Errorf(
			"source response exceeds %d bytes",
			MaxResponseBytes,
		)
	}

	contentType, _, _ := mime.ParseMediaType(
		resp.Header.Get("Content-Type"),
	)

	var digest string
	if contentType == "text/html" ||
		contentType == "application/xhtml+xml" {
		digest = NormalizeAndHash(string(body))
	} else {
		sum := sha256.Sum256(body)
		digest = hex.EncodeToString(sum[:])
	}
	etag, lm := resp.Header.Get("ETag"), resp.Header.Get("Last-Modified")
	f.mu.Lock()
	if etag != "" || lm != "" {
		if f.validators == nil {
			f.validators = map[string]validatorEntry{}
		}
		if _, exists := f.validators[rawURL]; !exists {
			evictOldest(f.validators, MaxValidatorsCacheSize)
		}
		f.validators[rawURL] = validatorEntry{etag: etag, lastModified: lm, digest: digest}
	} else {
		// A 200 with no validators supersedes any cached entry; keeping
		// it would let a later 304 return the stale digest.
		delete(f.validators, rawURL)
	}
	f.mu.Unlock()
	return digest, nil
}

// SeedValidators primes the conditional-GET cache from persisted state so a
// fresh process can still send If-None-Match / If-Modified-Since.
func (f *Fetcher) SeedValidators(url, etag, lastModified, digest string) {
	if digest == "" || (etag == "" && lastModified == "") {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.validators == nil {
		f.validators = map[string]validatorEntry{}
	}
	if _, exists := f.validators[url]; !exists {
		evictOldest(f.validators, MaxValidatorsCacheSize)
	}
	f.validators[url] = validatorEntry{etag: etag, lastModified: lastModified, digest: digest}
}

// Validators returns the cached validators for a URL, if any.
func (f *Fetcher) Validators(url string) (etag, lastModified string, ok bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	v, ok := f.validators[url]
	return v.etag, v.lastModified, ok
}
