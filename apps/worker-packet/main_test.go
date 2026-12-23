package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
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
