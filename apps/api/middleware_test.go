package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestMiddlewareRateLimitAndCanaryRedaction(t *testing.T) {
	var logBuf bytes.Buffer
	rl := NewRateLimiter(1)
	m := &Metrics{}
	h := WrapWithMiddleware(NewMux("../../rulepacks"), rl, m, &logBuf)

	canary := "CANARY_SECRET_AADHAAR_9999"
	req1 := httptest.NewRequest(http.MethodPost, "/v1/evaluate", bytes.NewBufferString(`{"canary":"`+canary+`"}`))
	req1.RemoteAddr = "10.0.0.1:1234"
	rec1 := httptest.NewRecorder()
	h.ServeHTTP(rec1, req1)

	if strings.Contains(logBuf.String(), canary) {
		t.Fatal("canary PII leaked into structured log")
	}
	if m.TotalRequests.Load() != 1 {
		t.Fatalf("expected 1 total request, got %d", m.TotalRequests.Load())
	}

	// Second request from same IP hits rate limit -> 429
	req2 := httptest.NewRequest(http.MethodGet, "/v1/schemes", nil)
	req2.RemoteAddr = "10.0.0.1:1234"
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429, got %d", rec2.Code)
	}
}
func TestRateLimiterResetsAfterWindow(t *testing.T) {
	rl := NewRateLimiterWithWindow(2, time.Minute)

	now := time.Date(
		2026, 12, 10,
		10, 0, 0, 0,
		time.UTC,
	)

	rl.now = func() time.Time {
		return now
	}

	ip := "10.0.0.1"

	if !rl.Allow(ip) {
		t.Fatal("first request should be allowed")
	}

	if !rl.Allow(ip) {
		t.Fatal("second request should be allowed")
	}

	if rl.Allow(ip) {
		t.Fatal("third request should be blocked")
	}

	now = now.Add(59 * time.Second)

	if rl.Allow(ip) {
		t.Fatal("request should remain blocked before expiration")
	}

	now = now.Add(time.Second)

	if !rl.Allow(ip) {
		t.Fatal("request should be allowed after expiration")
	}
}
func TestRateLimiterRemovesExpiredBuckets(t *testing.T) {
	rl := NewRateLimiterWithWindow(2, time.Minute)

	now := time.Now()

	rl.now = func() time.Time {
		return now
	}

	rl.Allow("10.0.0.1")
	rl.Allow("10.0.0.2")

	if len(rl.buckets) != 2 {
		t.Fatal("expected two client buckets")
	}

	now = now.Add(time.Minute)

	rl.Allow("10.0.0.3")

	if len(rl.buckets) != 1 {
		t.Fatalf(
			"expected one active bucket, got %d",
			len(rl.buckets),
		)
	}

	if _, exists := rl.buckets["10.0.0.3"]; !exists {
		t.Fatal("active client bucket is missing")
	}
}
func TestClientIP(t *testing.T) {
	cases := []struct {
		remoteAddr string
		expected   string
	}{
		{"10.0.0.1:1234", "10.0.0.1"},
		{"10.0.0.1:5678", "10.0.0.1"},
		{"[::1]:8080", "::1"},
		{"[2001:db8::1]:443", "2001:db8::1"},
		{"192.168.1.10", "192.168.1.10"},
		{"[::ffff:192.0.2.1]:443", "192.0.2.1"},
	}

	for _, tc := range cases {
		t.Run(tc.remoteAddr, func(t *testing.T) {
			if got := clientIP(tc.remoteAddr); got != tc.expected {
				t.Fatalf(
					"clientIP(%q) = %q; want %q",
					tc.remoteAddr,
					got,
					tc.expected,
				)
			}
		})
	}
}
func TestMiddlewareLimitsSameIPAcrossPorts(t *testing.T) {
	rl := NewRateLimiter(1)
	metrics := &Metrics{}

	handler := WrapWithMiddleware(
		http.HandlerFunc(
			func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusOK)
			},
		),
		rl,
		metrics,
		nil,
	)

	request := func(addr string) int {
		req := httptest.NewRequest(
			http.MethodGet,
			"/v1/schemes",
			nil,
		)

		req.RemoteAddr = addr

		rec := httptest.NewRecorder()

		handler.ServeHTTP(rec, req)

		return rec.Code
	}

	if got := request("10.0.0.1:1234"); got != 200 {
		t.Fatalf("expected 200, got %d", got)
	}

	if got := request("10.0.0.1:5678"); got != 429 {
		t.Fatalf("expected 429, got %d", got)
	}

	if got := request("10.0.0.2:1234"); got != 200 {
		t.Fatalf("different IP should be allowed, got %d", got)
	}

	if metrics.TotalRequests.Load() != 3 {
		t.Fatal("incorrect total request count")
	}

	if metrics.RateLimited.Load() != 1 {
		t.Fatal("incorrect rate-limited count")
	}
}
func TestRateLimiterConcurrentRequests(t *testing.T) {
	const limit = 10
	const requests = 100

	rl := NewRateLimiter(limit)

	var allowed atomic.Int64
	var wg sync.WaitGroup

	for i := 0; i < requests; i++ {
		wg.Add(1)

		go func() {
			defer wg.Done()

			if rl.Allow("10.0.0.1") {
				allowed.Add(1)
			}
		}()
	}

	wg.Wait()

	if got := allowed.Load(); got != limit {
		t.Fatalf(
			"expected %d allowed requests, got %d",
			limit,
			got,
		)
	}
}
func TestMiddlewareLogsActualStatus(t *testing.T) {
	cases := []struct {
		name   string
		method string
		path   string
		body   string
		status int
	}{
		{
			"success",
			http.MethodGet,
			"/v1/schemes",
			"",
			200,
		},
		{
			"invalid JSON",
			http.MethodPost,
			"/v1/evaluate",
			"{bad",
			400,
		},
		{
			"unknown scheme",
			http.MethodGet,
			"/v1/schemes/unknown/versions",
			"",
			404,
		},
		{
			"missing rulepack",
			http.MethodPost,
			"/v1/evaluate",
			"{}",
			422,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var logs bytes.Buffer

			handler := WrapWithMiddleware(
				NewMux("../../rulepacks"),
				nil,
				&Metrics{},
				&logs,
			)

			req := httptest.NewRequest(
				tc.method,
				tc.path,
				strings.NewReader(tc.body),
			)
			if tc.method == http.MethodPost {
				req.Header.Set("Content-Type", "application/json")
			}

			rec := httptest.NewRecorder()

			handler.ServeHTTP(rec, req)

			if rec.Code != tc.status {
				t.Fatalf(
					"expected status %d, got %d",
					tc.status,
					rec.Code,
				)
			}

			expected := "status=" + httpStatusString(tc.status)

			if !strings.Contains(logs.String(), expected) {
				t.Fatalf("unexpected log: %s", logs.String())
			}
		})
	}
}
func httpStatusString(status int) string {
	return strconv.Itoa(status)
}
func TestMiddlewareConcurrentLogging(t *testing.T) {
	var logs bytes.Buffer
	var wg sync.WaitGroup

	const requests = 100

	metrics := &Metrics{}

	handler := WrapWithMiddleware(
		NewMux("../../rulepacks"),
		nil,
		metrics,
		&logs,
	)

	for i := 0; i < requests; i++ {
		wg.Add(1)

		go func() {
			defer wg.Done()

			req := httptest.NewRequest(
				http.MethodGet,
				"/v1/schemes",
				nil,
			)

			rec := httptest.NewRecorder()

			handler.ServeHTTP(rec, req)

			if rec.Code != http.StatusOK {
				t.Errorf("expected 200, got %d", rec.Code)
			}
		}()
	}

	wg.Wait()

	if got := metrics.TotalRequests.Load(); got != requests {
		t.Fatalf("expected %d requests, got %d", requests, got)
	}

	lines := strings.Split(
		strings.TrimSpace(logs.String()),
		"\n",
	)

	if len(lines) != requests {
		t.Fatalf(
			"expected %d log entries, got %d",
			requests,
			len(lines),
		)
	}

	for _, line := range lines {
		if !strings.HasPrefix(
			line,
			"route=/v1/schemes status=200 latency_ms=",
		) {
			t.Errorf("malformed log entry: %s", line)
		}
	}
}

// Panics are recovered into a safe JSON 500 (#228) instead of propagating;
// a response already committed keeps its status. Panic details never leak
// into the body or the structured log.
func TestMiddlewareRecoversPanics(t *testing.T) {
	cases := []struct {
		name       string
		status     int
		wantCode   int
		wantLogged string
	}{
		{name: "panic before response", status: 0, wantCode: http.StatusInternalServerError, wantLogged: "status=500 "},
		{name: "panic after response", status: http.StatusAccepted, wantCode: http.StatusAccepted, wantLogged: "status=202 "},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var logs bytes.Buffer
			metrics := &Metrics{}
			handler := WrapWithMiddleware(
				http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if tc.status != 0 {
						w.WriteHeader(tc.status)
					}
					panic("test panic secret")
				}),
				nil, metrics, &logs,
			)
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/schemes", nil))
			if rec.Code != tc.wantCode {
				t.Fatalf("code = %d, want %d (body %s)", rec.Code, tc.wantCode, rec.Body.String())
			}
			if strings.Contains(rec.Body.String(), "test panic") || strings.Contains(logs.String(), "test panic") {
				t.Error("panic details must not leak into body or logs")
			}
			if tc.status == 0 && !strings.Contains(rec.Body.String(), "internal_error") {
				t.Errorf("expected safe internal_error body, got %s", rec.Body.String())
			}
			if !strings.Contains(logs.String(), tc.wantLogged) {
				t.Errorf("unexpected logged status: %s", logs.String())
			}
			if metrics.Panics.Load() != 1 {
				t.Errorf("panics metric = %d, want 1", metrics.Panics.Load())
			}
		})
	}
}
func TestMiddlewareLogsImplicitSuccess(t *testing.T) {
	var logs bytes.Buffer

	handler := WrapWithMiddleware(
		http.HandlerFunc(
			func(w http.ResponseWriter, r *http.Request) {
				// Normal completion without an explicit status.
			},
		),
		nil,
		&Metrics{},
		&logs,
	)

	req := httptest.NewRequest(
		http.MethodGet,
		"/v1/schemes",
		nil,
	)

	rec := httptest.NewRecorder()

	handler.ServeHTTP(rec, req)

	output := logs.String()

	if !strings.Contains(output, "status=200 ") {
		t.Errorf("expected implicit 200: %s", output)
	}

	if strings.Contains(output, "outcome=aborted") {
		t.Error("normal completion must not be marked aborted")
	}
}

func TestRateLimitHeadersAndBoundedBuckets(t *testing.T) {
	rl := NewRateLimiter(2)
	rl.maxBuckets = 2
	handler := WrapWithMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}), rl, &Metrics{}, nil)
	do := func(ip string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/v1/schemes", nil)
		req.RemoteAddr = ip + ":1234"
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec
	}
	rec := do("10.0.0.1")
	if rec.Header().Get("X-RateLimit-Limit") != "2" || rec.Header().Get("X-RateLimit-Remaining") != "1" || rec.Header().Get("X-RateLimit-Reset") == "" {
		t.Fatalf("missing rate-limit headers: %v", rec.Header())
	}
	do("10.0.0.2")
	if rec := do("10.0.0.3"); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("bucket bound: new client got %d, want 429", rec.Code)
	}
	if len(rl.buckets) > 2 {
		t.Fatalf("buckets grew past bound: %d", len(rl.buckets))
	}
}

func TestTrustedProxyClientIP(t *testing.T) {
	trusted, err := ParseTrustedProxies("10.0.0.0/8, 192.168.1.1")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ParseTrustedProxies("not-a-cidr"); err == nil {
		t.Fatal("invalid CIDR must error")
	}
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = "10.1.2.3:1234"
	req.Header.Set("X-Forwarded-For", "203.0.113.9, 10.1.2.3")
	if got := clientIPForRequest(req, trusted); got != "203.0.113.9" {
		t.Fatalf("trusted proxy XFF: got %s", got)
	}
	req.RemoteAddr = "198.51.100.7:1234" // untrusted peer: header ignored
	if got := clientIPForRequest(req, trusted); got != "198.51.100.7" {
		t.Fatalf("untrusted peer must not spoof XFF: got %s", got)
	}
	if got := clientIPForRequest(req, nil); got != "198.51.100.7" {
		t.Fatalf("nil trusted: got %s", got)
	}
}

func TestRateLimitExemptions(t *testing.T) {
	rl := NewRateLimiter(1)
	handler := WrapWithMiddleware(NewMux("../../rulepacks"), rl, &Metrics{}, nil)

	// Monitoring probes must not consume rate-limit quota.
	for _, path := range []string{"/healthz", "/readyz", "/metrics"} {
		for range 3 {
			req := httptest.NewRequest(http.MethodGet, path, nil)
			req.RemoteAddr = "10.0.0.9:1234"
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("%s expected 200 (exempt), got %d", path, rec.Code)
			}
		}
	}

	// Ordinary API route is still limited to 1 request.
	req1 := httptest.NewRequest(http.MethodGet, "/v1/schemes", nil)
	req1.RemoteAddr = "10.0.0.9:1234"
	rec1 := httptest.NewRecorder()
	handler.ServeHTTP(rec1, req1)
	if rec1.Code != http.StatusOK {
		t.Fatalf("first /v1/schemes expected 200, got %d", rec1.Code)
	}

	req2 := httptest.NewRequest(http.MethodGet, "/v1/schemes", nil)
	req2.RemoteAddr = "10.0.0.9:1234"
	rec2 := httptest.NewRecorder()
	handler.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusTooManyRequests {
		t.Fatalf("second /v1/schemes expected 429, got %d", rec2.Code)
	}
}
