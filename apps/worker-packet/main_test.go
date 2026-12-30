package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

const testWorkerToken = "test-internal-secret"

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", path, err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func trySymlink(t *testing.T, target, link string) {
	t.Helper()
	if err := os.Symlink(target, link); err != nil {
		t.Skipf("symlinks unavailable in this environment: %v", err)
	}
}

func TestResolveTemplatePathJail(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()

	validFile := filepath.Join(root, "in.example.merit-scholarship.json")
	nestedFile := filepath.Join(root, "nested", "form.json")
	secretFile := filepath.Join(outside, "secret.json")

	writeFile(t, validFile, `{}`)
	writeFile(t, nestedFile, `{}`)
	writeFile(t, secretFile, `{"secret":true}`)

	got, err := ResolveTemplatePath(root, "in.example.merit-scholarship.json")
	if err != nil {
		t.Fatalf("expected valid template path, got %v", err)
	}
	wantRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		t.Fatalf("eval root: %v", err)
	}
	if got != filepath.Join(wantRoot, "in.example.merit-scholarship.json") {
		t.Fatalf("unexpected resolved path: %s", got)
	}

	if _, err := ResolveTemplatePath(root, filepath.Join("nested", "form.json")); err != nil {
		t.Fatalf("expected valid nested template path, got %v", err)
	}

	cases := []string{
		"",
		"   ",
		".",
		"..",
		"../secret.json",
		"nested/../../secret.json",
		secretFile,
		"bad\x00name.json",
		"does-not-exist.json",
	}
	for _, rel := range cases {
		if _, err := ResolveTemplatePath(root, rel); err == nil {
			t.Errorf("expected error for template path %q, got nil", rel)
		}
	}
}

func TestResolveTemplatePathSymlinks(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()

	insideFile := filepath.Join(root, "real.json")
	outsideFile := filepath.Join(outside, "secret.json")
	writeFile(t, insideFile, `{}`)
	writeFile(t, outsideFile, `{"secret":true}`)

	t.Run("rejects symlink to outside file", func(t *testing.T) {
		link := filepath.Join(root, "escape.json")
		trySymlink(t, outsideFile, link)
		if _, err := ResolveTemplatePath(root, "escape.json"); err == nil {
			t.Fatal("expected symlink escape to outside file to be rejected")
		}
	})

	t.Run("rejects symlink to outside directory", func(t *testing.T) {
		linkDir := filepath.Join(root, "extdir")
		trySymlink(t, outside, linkDir)
		if _, err := ResolveTemplatePath(root, filepath.Join("extdir", "secret.json")); err == nil {
			t.Fatal("expected symlink escape via outside directory to be rejected")
		}
	})

	t.Run("allows symlink resolving inside root", func(t *testing.T) {
		link := filepath.Join(root, "alias.json")
		trySymlink(t, insideFile, link)
		if _, err := ResolveTemplatePath(root, "alias.json"); err != nil {
			t.Fatalf("expected valid internal symlink to succeed, got %v", err)
		}
	})
}

func TestHealthReadyMetricsEndpoints(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "sample.json"), `{"scheme_id":"s1","version":"1.0.0","fields":{}}`)

	metrics := &WorkerMetrics{}
	metrics.RenderRequests.Add(3)
	idx, err := BuildTemplateIndex(root)
	if err != nil {
		t.Fatal(err)
	}
	mux := NewMuxWithConfig(WorkerConfig{
		AuthToken: testWorkerToken,
		Index:     idx,
		Metrics:   metrics,
	})

	for path, want := range map[string]int{"/healthz": 200, "/readyz": 200, "/metrics": 200} {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != want {
			t.Fatalf("%s: got %d, want %d (%s)", path, rec.Code, want, rec.Body.String())
		}
		if path == "/metrics" && !strings.Contains(rec.Body.String(), "kenri_worker_render_requests_total 3") {
			t.Fatalf("unexpected /metrics output: %s", rec.Body.String())
		}
	}

	postReq := httptest.NewRequest(http.MethodPost, "/healthz", nil)
	postRec := httptest.NewRecorder()
	mux.ServeHTTP(postRec, postReq)
	if postRec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("expected 405 for POST /healthz, got %d", postRec.Code)
	}

	unready := NewMuxWithConfig(WorkerConfig{AuthToken: testWorkerToken, IndexErr: errTemplateNotFound})
	rec := httptest.NewRecorder()
	unready.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 for unready /readyz, got %d", rec.Code)
	}
}

func TestMetricsAuthDisabledAndDedicatedServer(t *testing.T) {
	const metricsSecret = "worker-metrics-secret"
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "sample.json"), `{"scheme_id":"s1","version":"1.0.0","fields":{}}`)
	idx, err := BuildTemplateIndex(root)
	if err != nil {
		t.Fatal(err)
	}

	t.Run("auth token rejects missing/invalid and allows matching bearer", func(t *testing.T) {
		metrics := &WorkerMetrics{}
		metrics.RenderRequests.Add(5)
		mux := NewMuxWithConfig(WorkerConfig{
			AuthToken:        testWorkerToken,
			MetricsAuthToken: metricsSecret,
			Index:            idx,
			Metrics:          metrics,
		})

		for _, auth := range []string{"", "Basic abc", "Bearer wrong", "Bearer " + testWorkerToken, "Bearer ", "Bearer " + metricsSecret + " extra", "Bearer\t" + metricsSecret} {
			req := httptest.NewRequest(http.MethodGet, "/metrics", nil)
			if auth != "" {
				req.Header.Set("Authorization", auth)
			}
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code != http.StatusUnauthorized {
				t.Fatalf("auth %q: status = %d, want 401", auth, rec.Code)
			}
			if rec.Header().Get("WWW-Authenticate") != "Bearer" {
				t.Fatalf("auth %q: missing WWW-Authenticate: Bearer", auth)
			}
			if strings.Contains(rec.Body.String(), "kenri_worker_render_requests_total") || strings.Contains(rec.Body.String(), metricsSecret) {
				t.Fatalf("auth %q: leaked metrics or secret: %s", auth, rec.Body.String())
			}
		}
		if got := metrics.AuthFailures.Load(); got != 7 {
			t.Fatalf("AuthFailures = %d, want 7", got)
		}

		for _, auth := range []string{"Bearer " + metricsSecret, "bearer " + metricsSecret, "BEARER   " + metricsSecret} {
			req := httptest.NewRequest(http.MethodGet, "/metrics", nil)
			req.Header.Set("Authorization", auth)
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "kenri_worker_render_requests_total 5") {
				t.Fatalf("authorized /metrics (%q): status=%d body=%s", auth, rec.Code, rec.Body.String())
			}
		}
	})

	t.Run("disabled omits /metrics route on public mux", func(t *testing.T) {
		mux := NewMuxWithConfig(WorkerConfig{
			AuthToken:       testWorkerToken,
			MetricsDisabled: true,
			Index:           idx,
			Metrics:         &WorkerMetrics{},
		})
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
		if rec.Code != http.StatusNotFound {
			t.Fatalf("disabled /metrics: status = %d, want 404", rec.Code)
		}
	})

	t.Run("dedicated metrics server enforces auth and method", func(t *testing.T) {
		metrics := &WorkerMetrics{}
		metrics.RenderRequests.Add(9)
		srv := newMetricsServer(":0", metrics, metricsSecret, nil)
		ts := httptest.NewServer(srv.Handler)
		defer ts.Close()

		resp, err := ts.Client().Get(ts.URL + "/metrics")
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("dedicated /metrics unauth status = %d, want 401", resp.StatusCode)
		}

		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/metrics", nil)
		req.Header.Set("Authorization", "Bearer "+metricsSecret)
		resp, err = ts.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusMethodNotAllowed {
			t.Fatalf("dedicated POST /metrics status = %d, want 405", resp.StatusCode)
		}

		req, _ = http.NewRequest(http.MethodGet, ts.URL+"/metrics", nil)
		req.Header.Set("Authorization", "Bearer "+metricsSecret)
		resp, err = ts.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("dedicated /metrics auth status = %d, want 200", resp.StatusCode)
		}
		if resp.Header.Get("X-Content-Type-Options") != "nosniff" || resp.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("dedicated /metrics missing security headers: %v", resp.Header)
		}

		// Public worker routes must not be served on the dedicated metrics listener.
		resp, err = ts.Client().Get(ts.URL + "/v1/render")
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("dedicated /v1/render status = %d, want 404", resp.StatusCode)
		}
	})

	t.Run("parseMetricsAuthToken rejects whitespace-only values", func(t *testing.T) {
		for _, tc := range []struct {
			raw     string
			want    string
			wantErr bool
		}{
			{"", "", false},
			{"  " + metricsSecret + " ", metricsSecret, false},
			{"   ", "", true},
			{"\n\t", "", true},
		} {
			got, err := parseMetricsAuthToken(tc.raw)
			if (err != nil) != tc.wantErr || got != tc.want {
				t.Errorf("parseMetricsAuthToken(%q) = (%q, %v), want (%q, err=%v)", tc.raw, got, err, tc.want, tc.wantErr)
			}
		}
	})

	t.Run("parseBoolEnv validates METRICS_DISABLED values", func(t *testing.T) {
		for _, tc := range []struct {
			raw     string
			want    bool
			wantErr bool
		}{
			{"", false, false},
			{"  true ", true, false},
			{"1", true, false},
			{"false", false, false},
			{"0", false, false},
			{"tru", false, true},
		} {
			got, err := parseBoolEnv("METRICS_DISABLED", tc.raw)
			if (err != nil) != tc.wantErr || got != tc.want {
				t.Errorf("parseBoolEnv(%q) = (%v, %v), want (%v, err=%v)", tc.raw, got, err, tc.want, tc.wantErr)
			}
		}
	})

	t.Run("serveAll shuts down sibling server on bind failure", func(t *testing.T) {
		occupied, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer occupied.Close()

		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		err = serveAll(ctx, 2*time.Second, newServer("127.0.0.1:0", http.NotFoundHandler()), newServer(occupied.Addr().String(), http.NotFoundHandler()))
		if !errors.Is(err, syscall.EADDRINUSE) {
			t.Fatalf("expected EADDRINUSE from serveAll, got %v", err)
		}
		if ctx.Err() != nil {
			t.Fatalf("serveAll waited for parent deadline instead of cancelling sibling: %v", ctx.Err())
		}
	})
}

func TestRenderEndpointAndAuth(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "sample.json"), `{
		"scheme_id": "in.example.merit-scholarship",
		"version": "0.2.0",
		"fields": {
			"applicant_dob": { "from": "dob", "required": true },
			"family_income": { "from": "income", "required": true },
			"optional_note": { "from": "note", "required": false }
		}
	}`)
	mux := NewMux(root, testWorkerToken)

	authPost := func(body, contentType, auth string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/v1/render", strings.NewReader(body))
		if contentType != "" {
			req.Header.Set("Content-Type", contentType)
		}
		if auth != "" {
			req.Header.Set("Authorization", auth)
		}
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		return rec
	}

	t.Run("rejects missing and invalid auth", func(t *testing.T) {
		payload := `{"template":"sample.json","data":{"dob":"2005-01-15","income":100000}}`
		for _, auth := range []string{"", "Basic abc", "Bearer wrong-token", "Bearer "} {
			rec := authPost(payload, "application/json", auth)
			if rec.Code != http.StatusUnauthorized {
				t.Errorf("auth %q: expected 401, got %d", auth, rec.Code)
			}
			if strings.Contains(rec.Body.String(), testWorkerToken) {
				t.Fatal("secret token leaked in error response")
			}
		}
	})

	t.Run("renders valid authenticated packet with security headers", func(t *testing.T) {
		payload := `{"template":"sample.json","data":{"dob":"2005-01-15","income":100000}}`
		rec := authPost(payload, "application/json", "Bearer "+testWorkerToken)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
		}
		if rec.Header().Get("Cache-Control") != "no-store" || rec.Header().Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("missing security headers: %v", rec.Header())
		}
		var resp RenderResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("decode response: %v", err)
		}
		if resp.SchemeID != "in.example.merit-scholarship" || resp.Fields["applicant_dob"] != "2005-01-15" {
			t.Fatalf("unexpected render response: %+v", resp)
		}
	})

	t.Run("rejects wrong method", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/v1/render", nil)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusMethodNotAllowed {
			t.Fatalf("expected 405, got %d", rec.Code)
		}
	})

	t.Run("rejects unsupported content type", func(t *testing.T) {
		rec := authPost(`{}`, "text/plain", "Bearer "+testWorkerToken)
		if rec.Code != http.StatusUnsupportedMediaType {
			t.Fatalf("expected 415, got %d", rec.Code)
		}
	})

	t.Run("rejects malformed JSON and unknown fields", func(t *testing.T) {
		for _, body := range []string{`{`, ``, `{"template":"sample.json","data":{},"extra":1}`} {
			rec := authPost(body, "application/json", "Bearer "+testWorkerToken)
			if rec.Code != http.StatusBadRequest {
				t.Errorf("expected 400 for body %q, got %d", body, rec.Code)
			}
		}
	})

	t.Run("rejects oversized request body", func(t *testing.T) {
		oversized := `{"template":"sample.json","data":{"blob":"` + strings.Repeat("a", maxRequestBodyBytes+100) + `"}}`
		rec := authPost(oversized, "application/json", "Bearer "+testWorkerToken)
		if rec.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("expected 413, got %d", rec.Code)
		}
	})

	t.Run("rejects missing required field", func(t *testing.T) {
		payload := `{"template":"sample.json","data":{"dob":"2005-01-15"}}`
		rec := authPost(payload, "application/json", "Bearer "+testWorkerToken)
		if rec.Code != http.StatusUnprocessableEntity {
			t.Fatalf("expected 422, got %d", rec.Code)
		}
	})

	t.Run("returns 404 for missing template without leaking paths", func(t *testing.T) {
		payload := `{"template":"missing.json","data":{}}`
		rec := authPost(payload, "application/json", "Bearer "+testWorkerToken)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404, got %d", rec.Code)
		}
		if strings.Contains(rec.Body.String(), root) {
			t.Fatalf("error response leaked template root path: %s", rec.Body.String())
		}
	})

	t.Run("handles concurrent requests safely against cached index", func(t *testing.T) {
		var wg sync.WaitGroup
		for range 8 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				payload := `{"template":"sample.json","data":{"dob":"2005-01-15","income":50000}}`
				rec := authPost(payload, "application/json", "Bearer "+testWorkerToken)
				if rec.Code != http.StatusOK {
					t.Errorf("concurrent request expected 200, got %d", rec.Code)
				}
			}()
		}
		wg.Wait()
	})
}

func TestAuthorizeBearer(t *testing.T) {
	if authorizeBearer("", "Bearer anything") {
		t.Fatal("empty expected token must fail closed")
	}
	if !authorizeBearer("secret-1", "Bearer secret-1") {
		t.Fatal("matching bearer token must pass")
	}
	if authorizeBearer("secret-1", "Bearer secret-2") {
		t.Fatal("mismatched bearer token must fail")
	}
}

func TestTemplateIndexReusesCache(t *testing.T) {
	root := t.TempDir()
	tplPath := filepath.Join(root, "cached.json")
	writeFile(t, tplPath, `{"scheme_id":"s1","version":"1.0.0","fields":{"a":{"from":"a","required":true}}}`)

	idx, err := BuildTemplateIndex(root)
	if err != nil {
		t.Fatal(err)
	}
	if idx.Count() != 1 {
		t.Fatalf("expected 1 cached template, got %d", idx.Count())
	}

	// Render should succeed from cache even without modifying disk.
	resp, err := RenderWithIndex(idx, RenderRequest{Template: "cached.json", Data: map[string]any{"a": "ok"}})
	if err != nil || resp.Fields["a"] != "ok" {
		t.Fatalf("unexpected cached render result: %+v err=%v", resp, err)
	}
}

func TestServeGracefulShutdown(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	srv := newServer("127.0.0.1:0", NewMux(t.TempDir(), testWorkerToken))
	done := make(chan error, 1)
	go func() {
		done <- serve(ctx, srv, 2*time.Second)
	}()
	time.Sleep(50 * time.Millisecond)
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("expected clean shutdown, got %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("serve did not shut down within deadline")
	}
}

func TestRunCLI(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "sample.json"), `{
		"scheme_id": "in.example.merit-scholarship",
		"version": "0.2.0",
		"fields": {
			"applicant_dob": { "from": "dob", "required": true }
		}
	}`)

	var out bytes.Buffer
	err := runCLI(root, strings.NewReader(`{"template":"sample.json","data":{"dob":"2006-05-01"}}`), &out)
	if err != nil {
		t.Fatalf("runCLI failed: %v", err)
	}
	if !strings.Contains(out.String(), `"applicant_dob": "2006-05-01"`) {
		t.Fatalf("unexpected CLI output: %s", out.String())
	}
}

func FuzzResolveTemplatePath(f *testing.F) {
	root := f.TempDir()
	if err := os.WriteFile(filepath.Join(root, "valid.json"), []byte(`{}`), 0o600); err != nil {
		f.Fatalf("seed file: %v", err)
	}
	for _, seed := range []string{
		"",
		"valid.json",
		"../secret.json",
		"a/../../b",
		"/etc/passwd",
		"a\\..\\b",
		"bad\x00path",
		"..",
		".",
	} {
		f.Add(seed)
	}
	rootReal, err := filepath.EvalSymlinks(root)
	if err != nil {
		f.Fatalf("eval root: %v", err)
	}
	f.Fuzz(func(t *testing.T, rel string) {
		got, err := ResolveTemplatePath(root, rel)
		if err == nil && !isWithinRoot(rootReal, got) {
			t.Fatalf("ResolveTemplatePath escaped root for %q: %s", rel, got)
		}
	})
}

func TestBuildTemplateIndexSymlinkJail(t *testing.T) {
	const validTemplate = `{"scheme_id":"s1","version":"1.0.0","fields":{"a":{"from":"a","required":true}}}`

	t.Run("skips symlink to outside file without reading it", func(t *testing.T) {
		root := t.TempDir()
		outside := t.TempDir()
		writeFile(t, filepath.Join(root, "real.json"), validTemplate)
		// Invalid JSON outside the root: reading it would make the walk fail.
		outsideFile := filepath.Join(outside, "secret.json")
		writeFile(t, outsideFile, `not json`)
		trySymlink(t, outsideFile, filepath.Join(root, "escape.json"))

		idx, err := BuildTemplateIndex(root)
		if err != nil {
			t.Fatalf("expected escaping symlink to be skipped, got %v", err)
		}
		if idx.Count() != 1 {
			t.Fatalf("expected only the real template to be cached, got %d", idx.Count())
		}
		if _, err := idx.Lookup("escape.json"); err == nil {
			t.Fatal("expected escaping symlink lookup to fail")
		}
	})

	t.Run("skips symlink to outside valid template", func(t *testing.T) {
		root := t.TempDir()
		outside := t.TempDir()
		outsideFile := filepath.Join(outside, "other.json")
		writeFile(t, outsideFile, validTemplate)
		trySymlink(t, outsideFile, filepath.Join(root, "escape.json"))

		idx, err := BuildTemplateIndex(root)
		if err != nil {
			t.Fatal(err)
		}
		if idx.Count() != 0 {
			t.Fatalf("expected no cached templates, got %d", idx.Count())
		}
	})

	t.Run("indexes symlink resolving inside root under its target", func(t *testing.T) {
		root := t.TempDir()
		writeFile(t, filepath.Join(root, "real.json"), validTemplate)
		trySymlink(t, filepath.Join(root, "real.json"), filepath.Join(root, "alias.json"))

		idx, err := BuildTemplateIndex(root)
		if err != nil {
			t.Fatal(err)
		}
		if idx.Count() != 1 {
			t.Fatalf("expected one cached template for file and alias, got %d", idx.Count())
		}
		resp, err := RenderWithIndex(idx, RenderRequest{Template: "alias.json", Data: map[string]any{"a": "ok"}})
		if err != nil || resp.Fields["a"] != "ok" {
			t.Fatalf("expected alias render to succeed: %+v err=%v", resp, err)
		}
	})
}

func TestBuildTemplateIndexRejectsMalformedTemplates(t *testing.T) {
	cases := map[string]string{
		"missing scheme_id": `{"version":"1.0.0","fields":{"a":{"from":"a"}}}`,
		"blank scheme_id":   `{"scheme_id":"  ","version":"1.0.0","fields":{"a":{"from":"a"}}}`,
		"missing version":   `{"scheme_id":"s1","fields":{"a":{"from":"a"}}}`,
		"empty field from":  `{"scheme_id":"s1","version":"1.0.0","fields":{"a":{"from":""}}}`,
		"missing fields":    `{"scheme_id":"s1","version":"1.0.0"}`,
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			writeFile(t, filepath.Join(root, "bad.json"), body)
			if _, err := BuildTemplateIndex(root); err == nil {
				t.Fatal("expected malformed template to fail index build")
			}
		})
	}
}

func TestBuildTemplateIndexAcceptsShippedTemplates(t *testing.T) {
	idx, err := BuildTemplateIndex("../../packages/form-templates")
	if err != nil {
		t.Fatalf("shipped templates must pass load-time validation: %v", err)
	}
	if idx.Count() == 0 {
		t.Fatal("expected shipped templates to be indexed")
	}
}

func TestRenderNewShippedTemplates(t *testing.T) {
	idx, err := BuildTemplateIndex("../../packages/form-templates")
	if err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		scheme string
		data   map[string]any
		want   map[string]any
		absent string
	}{
		{
			"uk.universal-credit",
			map[string]any{"annual_family_income": 0, "enrolled": false},
			map[string]any{"annual_family_income_gbp": 0, "enrolled": false},
			"annual_family_income",
		},
		{
			"us.federal.snap",
			map[string]any{"annual_family_income": 0, "enrolled": false},
			map[string]any{"annual_family_income_usd": 0, "enrolled": false},
			"annual_family_income",
		},
		{
			"ca.federal.dental-care",
			map[string]any{"other_private_coverage": false, "retired_pension_exception": true, "tax_returns_filed": true, "income_below_limit": true, "tax_residency": true},
			map[string]any{"other_private_coverage": false, "retired_pension_exception": true, "tax_returns_filed": true, "income_below_limit": true, "tax_residency": true},
			"tax_returns_filed",
		},
	}
	for _, tc := range tests {
		t.Run(tc.scheme, func(t *testing.T) {
			tc.data["unrelated"] = "synthetic extra"
			req := RenderRequest{Template: tc.scheme + ".json", Data: tc.data}
			got, err := RenderWithIndex(idx, req)
			if err != nil {
				t.Fatal(err)
			}
			if got.SchemeID != tc.scheme || got.Version != "0.1.0" || !reflect.DeepEqual(got.Fields, tc.want) {
				t.Fatalf("unexpected mapped packet: %+v", got)
			}
			delete(tc.data, tc.absent)
			if _, err := RenderWithIndex(idx, req); !errors.Is(err, errMissingRequired) {
				t.Fatalf("missing required input %s should fail, got %v", tc.absent, err)
			}
		})
	}
}

func TestTemplateIndexReloadFailSafeAndUpdate(t *testing.T) {
	root := t.TempDir()
	tplPath := filepath.Join(root, "sample.json")
	writeFile(t, tplPath, `{"scheme_id":"s1","version":"1.0.0","fields":{"a":{"from":"a","required":true}}}`)

	idx, err := BuildTemplateIndex(root)
	if err != nil {
		t.Fatalf("BuildTemplateIndex: %v", err)
	}

	// Mutating the map returned by Lookup must not affect cached entries.
	gotV1, err := idx.Lookup("sample.json")
	if err != nil || gotV1.Version != "1.0.0" {
		t.Fatalf("initial Lookup: got %+v err=%v", gotV1, err)
	}
	gotV1.Fields["injected"] = TemplateField{From: "evil", Required: true}
	gotV1Again, err := idx.Lookup("sample.json")
	if err != nil {
		t.Fatalf("second Lookup: %v", err)
	}
	if _, leaked := gotV1Again.Fields["injected"]; leaked {
		t.Fatal("Lookup exposed mutable internal Fields map")
	}

	// Corrupt template on disk -> Reload must fail and keep previous valid index.
	writeFile(t, tplPath, `{invalid json`)
	if err := idx.Reload(); err == nil {
		t.Fatal("expected Reload to fail on corrupt template")
	}
	afterCorrupt, err := idx.Lookup("sample.json")
	if err != nil {
		t.Fatalf("expected previous valid template after failed Reload, got %v", err)
	}
	if afterCorrupt.Version != "1.0.0" || afterCorrupt.SchemeID != "s1" {
		t.Fatalf("unexpected template after failed Reload: %+v", afterCorrupt)
	}

	// Fix and update template -> Reload must atomically serve the new version.
	writeFile(t, tplPath, `{"scheme_id":"s1","version":"2.0.0","fields":{"b":{"from":"b","required":true}}}`)
	if err := idx.Reload(); err != nil {
		t.Fatalf("expected Reload to succeed on updated template, got %v", err)
	}
	gotV2, err := idx.Lookup("sample.json")
	if err != nil {
		t.Fatalf("Lookup after successful Reload: %v", err)
	}
	if gotV2.Version != "2.0.0" || gotV2.Fields["b"].From != "b" {
		t.Fatalf("expected reloaded v2 template, got %+v", gotV2)
	}
	if _, oldPresent := gotV2.Fields["a"]; oldPresent {
		t.Fatalf("expected old fields to be replaced, got %+v", gotV2.Fields)
	}

	// Nil receiver must fail cleanly without panicking.
	var nilIdx *TemplateIndex
	if err := nilIdx.Reload(); err != errIndexNotReady {
		t.Fatalf("expected errIndexNotReady for nil Reload, got %v", err)
	}
}

func TestTemplateIndexConcurrentLookupAndReload(t *testing.T) {
	root := t.TempDir()
	tplPath := filepath.Join(root, "sample.json")
	v1 := `{"scheme_id":"s1","version":"1.0.0","fields":{"a":{"from":"a","required":true}}}`
	v2 := `{"scheme_id":"s1","version":"2.0.0","fields":{"a":{"from":"a","required":true},"b":{"from":"b","required":false}}}`
	writeFile(t, tplPath, v1)

	idx, err := BuildTemplateIndex(root)
	if err != nil {
		t.Fatalf("BuildTemplateIndex: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var readerWG sync.WaitGroup
	for range 8 {
		readerWG.Add(1)
		go func() {
			defer readerWG.Done()
			for {
				select {
				case <-ctx.Done():
					return
				default:
				}
				tpl, err := idx.Lookup("sample.json")
				if err != nil {
					t.Errorf("concurrent Lookup failed: %v", err)
					return
				}
				switch tpl.Version {
				case "1.0.0":
					if len(tpl.Fields) != 1 || tpl.Fields["a"].From != "a" {
						t.Errorf("corrupt v1 template read: %+v", tpl)
						return
					}
				case "2.0.0":
					if len(tpl.Fields) != 2 || tpl.Fields["b"].From != "b" {
						t.Errorf("corrupt v2 template read: %+v", tpl)
						return
					}
				default:
					t.Errorf("unexpected template version: %q", tpl.Version)
					return
				}
				// Mutate returned copy to ensure no race against cached state.
				tpl.Fields["caller_local"] = TemplateField{From: "tmp"}
				_ = idx.Count()
			}
		}()
	}

	// Atomically swap template files via rename while interleaving failing reloads.
	var reloadWG sync.WaitGroup
	reloadWG.Add(1)
	go func() {
		defer reloadWG.Done()
		tmpPath := filepath.Join(root, "sample.tmp")
		for i := range 25 {
			var content string
			expectErr := false
			switch i % 3 {
			case 0:
				content = v2
			case 1:
				content = `{corrupt`
				expectErr = true
			default:
				content = v1
			}
			if err := os.WriteFile(tmpPath, []byte(content), 0o600); err != nil {
				t.Errorf("write tmp: %v", err)
				return
			}
			if err := os.Rename(tmpPath, tplPath); err != nil {
				t.Errorf("rename tmp: %v", err)
				return
			}
			err := idx.Reload()
			if expectErr && err == nil {
				t.Errorf("iteration %d: expected Reload error on corrupt template", i)
				return
			}
			if !expectErr && err != nil {
				t.Errorf("iteration %d: unexpected Reload error: %v", i, err)
				return
			}
		}
	}()

	reloadWG.Wait()

	// Also exercise concurrent Reload() vs Reload() while readers remain active.
	writeFile(t, tplPath, v2)
	var multiReloadWG sync.WaitGroup
	for range 4 {
		multiReloadWG.Add(1)
		go func() {
			defer multiReloadWG.Done()
			for range 10 {
				if err := idx.Reload(); err != nil {
					t.Errorf("parallel Reload failed: %v", err)
					return
				}
			}
		}()
	}
	multiReloadWG.Wait()

	cancel()
	readerWG.Wait()
}

func TestStartReloadWatcherHandlesSignalAndShutdown(t *testing.T) {
	root := t.TempDir()
	tplPath := filepath.Join(root, "sample.json")
	writeFile(t, tplPath, `{"scheme_id":"s1","version":"1.0.0","fields":{"a":{"from":"a","required":true}}}`)

	idx, err := BuildTemplateIndex(root)
	if err != nil {
		t.Fatalf("BuildTemplateIndex: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	sigCh := make(chan os.Signal, 1)
	logCh := make(chan string, 4)

	done := startReloadWatcher(ctx, sigCh, idx, func(format string, args ...any) {
		logCh <- fmt.Sprintf(format, args...)
	})

	// Valid reload on SIGHUP.
	writeFile(t, tplPath, `{"scheme_id":"s1","version":"2.0.0","fields":{"a":{"from":"a","required":true}}}`)
	sigCh <- syscall.SIGHUP
	select {
	case msg := <-logCh:
		if !strings.Contains(msg, "reload succeeded") {
			t.Fatalf("unexpected reload success log: %s", msg)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for reload success log")
	}

	got, err := idx.Lookup("sample.json")
	if err != nil || got.Version != "2.0.0" {
		t.Fatalf("expected v2 after SIGHUP reload, got %+v err=%v", got, err)
	}

	// Failed reload on SIGHUP keeps v2 active.
	writeFile(t, tplPath, `{bad`)
	sigCh <- syscall.SIGHUP
	select {
	case msg := <-logCh:
		if !strings.Contains(msg, "reload failed") {
			t.Fatalf("unexpected reload failure log: %s", msg)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for reload failure log")
	}

	stillV2, err := idx.Lookup("sample.json")
	if err != nil || stillV2.Version != "2.0.0" {
		t.Fatalf("expected v2 to remain active after failed SIGHUP reload, got %+v err=%v", stillV2, err)
	}

	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("reload watcher did not exit on context cancellation")
	}
}
