package monitor

import (
	"context"
	"errors"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func response(status int, body string, header http.Header) *http.Response {
	if header == nil {
		header = http.Header{}
	}
	return &http.Response{
		StatusCode: status,
		Header:     header,
		Body:       io.NopCloser(strings.NewReader(body)),
	}
}

func TestRobotsCachedPerOrigin(t *testing.T) {
	var robotsHits atomic.Int32
	f := NewFetcher([]string{"example.gov.in"})
	f.Client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
		if req.URL.Path == "/robots.txt" {
			robotsHits.Add(1)
			return response(200, "User-agent: *\nDisallow: /private\n", nil), nil
		}
		return response(200, "ok", http.Header{"Content-Type": {"text/plain"}}), nil
	})
	for _, u := range []string{
		"https://example.gov.in/a",
		"https://example.gov.in/b",
		"https://example.gov.in/c",
	} {
		if _, err := f.FetchDigest(context.Background(), u); err != nil {
			t.Fatalf("FetchDigest(%s): %v", u, err)
		}
	}
	if got := robotsHits.Load(); got != 1 {
		t.Fatalf("robots.txt fetched %d times, want 1 (per-origin cache)", got)
	}
	if _, err := f.FetchDigest(context.Background(), "https://example.gov.in/private/x"); err == nil {
		t.Fatal("expected cached robots rules to still disallow /private")
	}
}

func TestConditionalGET304ReturnsCachedDigest(t *testing.T) {
	var pageHits atomic.Int32
	f := NewFetcher([]string{"example.gov.in"})
	f.Client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
		if req.URL.Path == "/robots.txt" {
			return response(404, "", nil), nil
		}
		pageHits.Add(1)
		if req.Header.Get("If-None-Match") == `"v1"` &&
			req.Header.Get("If-Modified-Since") == "Wed, 01 Jan 2025 00:00:00 GMT" {
			return response(http.StatusNotModified, "", nil), nil
		}
		h := http.Header{}
		h.Set("Content-Type", "text/plain")
		h.Set("ETag", `"v1"`)
		h.Set("Last-Modified", "Wed, 01 Jan 2025 00:00:00 GMT")
		return response(200, "benefit rules", h), nil
	})
	first, err := f.FetchDigest(context.Background(), "https://example.gov.in/page")
	if err != nil {
		t.Fatal(err)
	}
	second, err := f.FetchDigest(context.Background(), "https://example.gov.in/page")
	if err != nil {
		t.Fatal(err)
	}
	if first != second || first == "" {
		t.Fatalf("304 digest = %q, want cached %q", second, first)
	}
	if pageHits.Load() != 2 {
		t.Fatalf("page hits = %d, want 2 (second conditional)", pageHits.Load())
	}
	if etag, _, ok := f.Validators("https://example.gov.in/page"); !ok || etag != `"v1"` {
		t.Fatalf("validators etag = %q ok=%v", etag, ok)
	}
}

func TestDiffWatchAlertsAndStateRoundTrip(t *testing.T) {
	now := time.Date(2026, 12, 19, 0, 0, 0, 0, time.UTC)
	state := &WatchState{Version: 1, Entries: map[string]WatchEntry{
		"https://a.example/changed": {Digest: strings.Repeat("a", 64)},
		"https://a.example/same":    {Digest: strings.Repeat("b", 64)},
		"https://a.example/down":    {Digest: strings.Repeat("c", 64)},
	}}
	obs := []Observation{
		{URL: "https://a.example/changed", Digest: strings.Repeat("d", 64), Status: "ok", ReviewDue: "2026-12-25"},
		{URL: "https://a.example/same", Digest: strings.Repeat("b", 64), Status: "ok"},
		{URL: "https://a.example/new", Digest: strings.Repeat("e", 64), Status: "ok"},
		{URL: "https://a.example/down", Status: "boom"},
	}
	alerts := DiffWatch(state, obs, now)
	kinds := map[string]string{}
	for _, a := range alerts {
		kinds[a.URL+"/"+a.Type] = a.Detail
	}
	for _, want := range []string{
		"https://a.example/changed/changed",
		"https://a.example/changed/review_due",
		"https://a.example/new/new",
		"https://a.example/down/fetch_failed",
	} {
		if _, ok := kinds[want]; !ok {
			t.Errorf("missing alert %s in %v", want, alerts)
		}
	}
	if state.Entries["https://a.example/down"].Digest != strings.Repeat("c", 64) {
		t.Error("failed fetch overwrote baseline digest")
	}
	if state.Entries["https://a.example/changed"].Digest != strings.Repeat("d", 64) {
		t.Error("changed digest not folded into baseline")
	}

	path := filepath.Join(t.TempDir(), "state.json")
	if err := state.Save(path); err != nil {
		t.Fatal(err)
	}
	loaded, err := LoadWatchState(path)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.Entries["https://a.example/new"].Digest != strings.Repeat("e", 64) {
		t.Fatalf("round trip lost entry: %+v", loaded.Entries)
	}
	fresh, err := LoadWatchState(filepath.Join(t.TempDir(), "missing.json"))
	if err != nil || len(fresh.Entries) != 0 {
		t.Fatalf("missing state = %+v, %v; want empty baseline", fresh, err)
	}
}

type countingFetcher struct{ calls atomic.Int32 }

func (c *countingFetcher) FetchDigest(_ context.Context, raw string) (string, error) {
	c.calls.Add(1)
	if strings.Contains(raw, "bad") {
		return "", errors.New("nope")
	}
	return strings.Repeat("f", 64), nil
}

func TestCheckURLsPoolDedupOrderAndErrors(t *testing.T) {
	f := &countingFetcher{}
	urls := []string{
		"https://one.example/a",
		"https://two.example/b",
		"https://one.example/a", // duplicate: fetched once
		"https://two.example/bad",
	}
	got := CheckURLs(context.Background(), f, urls, 2, time.Millisecond)
	if len(got) != 3 {
		t.Fatalf("observations = %d, want 3 unique", len(got))
	}
	if got[0].URL != urls[0] || got[1].URL != urls[1] || got[2].URL != urls[3] {
		t.Fatalf("order not preserved: %+v", got)
	}
	if got[2].Status == "ok" {
		t.Fatal("bad URL should carry fetch error status")
	}
	if f.calls.Load() != 3 {
		t.Fatalf("fetch calls = %d, want 3", f.calls.Load())
	}
}

func TestStaleValidatorsClearedWhen200HasNone(t *testing.T) {
	var hits atomic.Int32
	f := NewFetcher([]string{"example.gov.in"})
	f.Client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
		if req.URL.Path == "/robots.txt" {
			return response(404, "", nil), nil
		}
		switch hits.Add(1) {
		case 1:
			h := http.Header{}
			h.Set("Content-Type", "text/plain")
			h.Set("ETag", `"v1"`)
			return response(200, "v1", h), nil
		case 2:
			// Conditional GET, but the page changed and the server no
			// longer sends validators.
			if req.Header.Get("If-None-Match") != `"v1"` {
				t.Errorf("second request missing If-None-Match, got %q", req.Header.Get("If-None-Match"))
			}
			return response(200, "v2", http.Header{"Content-Type": {"text/plain"}}), nil
		default:
			if got := req.Header.Get("If-None-Match"); got != "" {
				t.Errorf("stale validator sent after validator-less 200: %q", got)
			}
			return response(200, "v2", http.Header{"Content-Type": {"text/plain"}}), nil
		}
	})
	for i := 0; i < 3; i++ {
		if _, err := f.FetchDigest(context.Background(), "https://example.gov.in/page"); err != nil {
			t.Fatal(err)
		}
	}
	if _, _, ok := f.Validators("https://example.gov.in/page"); ok {
		t.Fatal("validators should be cleared after a validator-less 200")
	}
}

func TestDiffWatchZeroValueState(t *testing.T) {
	// A zero-value WatchState (nil Entries) must not panic on assignment.
	state := &WatchState{}
	alerts := DiffWatch(state, []Observation{
		{URL: "https://a.example/new", Digest: strings.Repeat("e", 64), Status: "ok"},
	}, time.Date(2026, 12, 19, 0, 0, 0, 0, time.UTC))
	if len(alerts) != 1 || alerts[0].Type != AlertNew {
		t.Fatalf("alerts = %+v, want one new alert", alerts)
	}
	if state.Entries["https://a.example/new"].Digest == "" {
		t.Fatal("baseline entry not recorded")
	}
}
