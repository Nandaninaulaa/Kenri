package main

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Metrics tracks payload-free request counts (#65).
type Metrics struct {
	TotalRequests atomic.Int64
	RateLimited   atomic.Int64
	Panics        atomic.Int64
}

// Render returns payload-free Prometheus text exposition for /metrics.
func (m *Metrics) Render() string {
	if m == nil {
		m = &Metrics{}
	}
	return fmt.Sprintf(
		"# HELP kenri_http_requests_total Total HTTP requests received.\n"+
			"# TYPE kenri_http_requests_total counter\n"+
			"kenri_http_requests_total %d\n"+
			"# HELP kenri_http_rate_limited_total Requests rejected by the rate limiter.\n"+
			"# TYPE kenri_http_rate_limited_total counter\n"+
			"kenri_http_rate_limited_total %d\n"+
			"# HELP kenri_http_panics_total Handler panics recovered by middleware.\n"+
			"# TYPE kenri_http_panics_total counter\n"+
			"kenri_http_panics_total %d\n",
		m.TotalRequests.Load(), m.RateLimited.Load(), m.Panics.Load(),
	)
}

// RateLimiter implements a simple per-IP token bucket (#63).
const defaultRateLimitWindow = time.Minute

type rateLimitBucket struct {
	count     int
	expiresAt time.Time
}

// RateLimiter implements a concurrency-safe,
// fixed-window per-IP rate limiter.
type RateLimiter struct {
	mu          sync.Mutex
	buckets     map[string]rateLimitBucket
	limit       int
	window      time.Duration
	now         func() time.Time
	nextCleanup time.Time
	maxBuckets  int
}

// DefaultMaxRateLimitBuckets bounds limiter memory under IP churn.
const DefaultMaxRateLimitBuckets = 10000

func NewRateLimiter(limit int) *RateLimiter {
	return NewRateLimiterWithWindow(
		limit,
		defaultRateLimitWindow,
	)
}

func NewRateLimiterWithWindow(
	limit int,
	window time.Duration,
) *RateLimiter {
	if window <= 0 {
		window = defaultRateLimitWindow
	}

	return &RateLimiter{
		buckets:    make(map[string]rateLimitBucket),
		limit:      limit,
		window:     window,
		now:        time.Now,
		maxBuckets: DefaultMaxRateLimitBuckets,
	}
}

func (rl *RateLimiter) Allow(ip string) bool {
	allowed, _, _ := rl.AllowWithInfo(ip)
	return allowed
}

// AllowWithInfo reports whether the request is allowed plus the remaining
// quota and seconds until the caller's window resets, for X-RateLimit-*.
func (rl *RateLimiter) AllowWithInfo(ip string) (allowed bool, remaining int, resetSeconds int) {
	rl.mu.Lock()
	defer rl.mu.Unlock()

	now := rl.now()

	// Periodically remove expired client buckets.
	if !now.Before(rl.nextCleanup) {
		for key, bucket := range rl.buckets {
			if !now.Before(bucket.expiresAt) {
				delete(rl.buckets, key)
			}
		}
		rl.nextCleanup = now.Add(rl.window)
	}

	if rl.limit <= 0 {
		return false, 0, int(rl.window.Seconds())
	}

	bucket, exists := rl.buckets[ip]
	if !exists || !now.Before(bucket.expiresAt) {
		if !exists && rl.maxBuckets > 0 && len(rl.buckets) >= rl.maxBuckets {
			// Bound memory: sweep expired buckets once, then fail closed
			// for brand-new clients rather than growing without limit.
			for key, b := range rl.buckets {
				if !now.Before(b.expiresAt) {
					delete(rl.buckets, key)
				}
			}
			if len(rl.buckets) >= rl.maxBuckets {
				return false, 0, int(rl.window.Seconds())
			}
		}
		bucket = rateLimitBucket{expiresAt: now.Add(rl.window)}
	}

	reset := int(bucket.expiresAt.Sub(now).Seconds())
	if reset < 0 {
		reset = 0
	}
	if bucket.count >= rl.limit {
		rl.buckets[ip] = bucket
		return false, 0, reset
	}

	bucket.count++
	rl.buckets[ip] = bucket
	return true, rl.limit - bucket.count, reset
}

// TrustedProxies holds CIDRs whose X-Forwarded-For header may be trusted.
type TrustedProxies struct {
	nets []*net.IPNet
}

// ParseTrustedProxies parses a comma-separated CIDR list (bare IPs are
// treated as /32 or /128). Empty input means trust nobody.
func ParseTrustedProxies(spec string) (*TrustedProxies, error) {
	tp := &TrustedProxies{}
	for _, part := range strings.Split(spec, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		if !strings.Contains(part, "/") {
			if ip := net.ParseIP(part); ip != nil {
				if ip.To4() != nil {
					part += "/32"
				} else {
					part += "/128"
				}
			}
		}
		_, network, err := net.ParseCIDR(part)
		if err != nil {
			return nil, fmt.Errorf("invalid trusted proxy CIDR %q: %w", part, err)
		}
		tp.nets = append(tp.nets, network)
	}
	return tp, nil
}

func (tp *TrustedProxies) trusts(ip string) bool {
	if tp == nil {
		return false
	}
	parsed := net.ParseIP(ip)
	if parsed == nil {
		return false
	}
	for _, network := range tp.nets {
		if network.Contains(parsed) {
			return true
		}
	}
	return false
}

// clientIPForRequest returns the peer IP, honouring X-Forwarded-For only
// when the direct peer is a configured trusted proxy.
func clientIPForRequest(r *http.Request, trusted *TrustedProxies) string {
	peer := clientIP(r.RemoteAddr)
	if trusted.trusts(peer) {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			first := strings.TrimSpace(strings.Split(xff, ",")[0])
			if ip := net.ParseIP(first); ip != nil {
				return ip.String()
			}
		}
	}
	return peer
}

// clientIP extracts the network peer IP without its port.
// Forwarded headers are not trusted.
func clientIP(remoteAddr string) string {
	host, _, err := net.SplitHostPort(remoteAddr)

	if err != nil {
		host = remoteAddr
	}

	if ip := net.ParseIP(host); ip != nil {
		return ip.String()
	}

	return host
}

// LogLine formats an allowlisted structured log entry with zero request-body PII (#64).
func LogLine(route string, status int, latency time.Duration) string {
	return fmt.Sprintf("route=%s status=%d latency_ms=%d", route, status, latency.Milliseconds())
}

// WrapWithMiddleware applies rate limiting, metrics,
// and concurrency-safe allowlisted logging.
func WrapWithMiddleware(
	next http.Handler,
	rl *RateLimiter,
	m *Metrics,
	logWriter io.Writer,
) http.Handler {
	return WrapWithMiddlewareOptions(next, rl, m, logWriter, nil)
}

// WrapWithMiddlewareOptions is WrapWithMiddleware plus trusted-proxy
// handling for client IP extraction.
func WrapWithMiddlewareOptions(
	next http.Handler,
	rl *RateLimiter,
	m *Metrics,
	logWriter io.Writer,
	trusted *TrustedProxies,
) http.Handler {
	var logMu sync.Mutex

	return http.HandlerFunc(
		func(w http.ResponseWriter, r *http.Request) {
			start := time.Now()

			recorder := &statusRecorder{
				ResponseWriter: w,
				status:         http.StatusOK,
			}

			completed := false

			if m != nil {
				m.TotalRequests.Add(1)
			}

			defer func() {
				if logWriter == nil {
					return
				}

				status := recorder.status

				// A handler that aborted before committing
				// a response has no actual HTTP status.
				if !completed && !recorder.wroteHeader {
					status = 0
				}

				line := LogLine(
					logRoute(r),
					status,
					time.Since(start),
				)

				if !completed {
					line += " outcome=aborted"
				}

				logMu.Lock()
				defer logMu.Unlock()

				_, _ = fmt.Fprintln(logWriter, line)
			}()

			// Recover handler panics into a safe JSON 500. Registered after
			// the logging defer so it runs first and the log sees status 500.
			defer func() {
				if recovered := recover(); recovered != nil {
					if m != nil {
						m.Panics.Add(1)
					}
					if !recorder.wroteHeader {
						writeError(recorder, http.StatusInternalServerError, "internal_error", "internal server error")
					}
					completed = true
				}
			}()

			if rl != nil && !isRateLimitExempt(r.URL.Path) {
				allowed, remaining, reset := rl.AllowWithInfo(clientIPForRequest(r, trusted))
				recorder.Header().Set("X-RateLimit-Limit", strconv.Itoa(rl.limit))
				recorder.Header().Set("X-RateLimit-Remaining", strconv.Itoa(remaining))
				recorder.Header().Set("X-RateLimit-Reset", strconv.Itoa(reset))
				if !allowed {
					if m != nil {
						m.RateLimited.Add(1)
					}

					seconds := rl.window / time.Second

					if rl.window%time.Second != 0 {
						seconds++
					}

					recorder.Header().Set(
						"Retry-After",
						fmt.Sprintf("%d", seconds),
					)

					writeError(
						recorder,
						http.StatusTooManyRequests,
						"rate_limited",
						"too many requests",
					)

					completed = true
					return
				}
			}

			next.ServeHTTP(recorder, r)

			completed = true
		},
	)
}

// statusRecorder captures the final HTTP response status.
type statusRecorder struct {
	http.ResponseWriter
	status      int
	wroteHeader bool
}

func (sr *statusRecorder) WriteHeader(code int) {
	if sr.wroteHeader {
		return
	}

	// Informational responses do not finalize the status.
	if code >= 100 && code < 200 && code != http.StatusSwitchingProtocols {
		sr.ResponseWriter.WriteHeader(code)
		return
	}

	sr.status = code
	sr.wroteHeader = true

	sr.ResponseWriter.WriteHeader(code)
}

func (sr *statusRecorder) Write(data []byte) (int, error) {
	if !sr.wroteHeader {
		sr.WriteHeader(http.StatusOK)
	}

	return sr.ResponseWriter.Write(data)
}

func (sr *statusRecorder) Unwrap() http.ResponseWriter {
	return sr.ResponseWriter
}
func isRateLimitExempt(path string) bool {
	switch path {
	case "/healthz", "/readyz", "/metrics":
		return true
	default:
		return false
	}
}

func logRoute(r *http.Request) string {
	switch r.Pattern {
	case "GET /v1/schemes":
		return "/v1/schemes"

	case "GET /v1/schemes/{id}/versions":
		return "/v1/schemes/{id}/versions"

	case "POST /v1/evaluate":
		return "/v1/evaluate"

	case "POST /v1/screen":
		return "/v1/screen"

	case "POST /v1/packets":
		return "/v1/packets"

	case "GET /healthz":
		return "/healthz"

	case "GET /readyz":
		return "/readyz"

	case "GET /metrics":
		return "/metrics"

	default:
		return "unknown"
	}
}
