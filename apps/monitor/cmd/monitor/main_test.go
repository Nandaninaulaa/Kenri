package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/SynthReaper/Kenri/apps/monitor"
)

type stubFetcher struct {
	digests map[string]string
}

func (s stubFetcher) FetchDigest(ctx context.Context, rawURL string) (string, error) {
	d, ok := s.digests[rawURL]
	if !ok {
		return "", errors.New("missing stub digest")
	}
	return d, nil
}

func writeFixtureFile(t *testing.T) string {
	t.Helper()

	unchanged := monitor.NormalizeAndHash("<p>Unchanged page</p>")
	oldHash := monitor.NormalizeAndHash("<p>Income cap: 800000</p>")

	programs := []monitor.LiveProgram{
		{
			ID:           "id-unchanged",
			Slug:         "unchanged-scheme",
			Source:       "https://www.gov.uk/unchanged",
			ReviewBy:     "2027-06-01",
			SnapshotHash: unchanged,
			RulepackSpec: json.RawMessage(`{"id":"uk.gov.unchanged"}`),
		},
		{
			ID:           "id-modified",
			Slug:         "modified-scheme",
			Source:       "https://www.gov.uk/modified",
			ReviewBy:     "2027-06-01",
			SnapshotHash: oldHash,
			RulepackSpec: json.RawMessage(`{"id":"uk.gov.modified"}`),
		},
		{
			ID:           "id-expiring",
			Slug:         "near-expiry-scheme",
			Source:       "https://www.gov.uk/expiring",
			ReviewBy:     "2026-12-25",
			SnapshotHash: unchanged,
			RulepackSpec: json.RawMessage(`{"id":"uk.gov.near_expiry"}`),
		},
	}

	raw, err := json.Marshal(programs)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "live_programs.json")
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestRunCLIOutputsActionableSchemesAndURLs(t *testing.T) {
	fixture := writeFixtureFile(t)
	fetcher := stubFetcher{
		digests: map[string]string{
			"https://www.gov.uk/unchanged": monitor.NormalizeAndHash("<p>Unchanged page</p>"),
			"https://www.gov.uk/modified":  monitor.NormalizeAndHash("<p>Income cap: 950000</p>"),
			"https://www.gov.uk/expiring":  monitor.NormalizeAndHash("<p>Unchanged page</p>"),
		},
	}

	var stdout, stderr bytes.Buffer
	code := run(
		[]string{"--input", fixture, "--as-of", "2026-12-13", "--live"},
		&stdout,
		&stderr,
		fetcher,
	)

	if code != 0 {
		t.Fatalf("exit code = %d, stderr = %s", code, stderr.String())
	}

	out := stdout.String()
	for _, want := range []string{
		"SOURCE [uk.gov.modified]: changed url=https://www.gov.uk/modified",
		"REVIEW [uk.gov.near_expiry]: due_soon review_by=2026-12-25 days_remaining=12 url=https://www.gov.uk/expiring",
		"programs=3 flagged=2 review_alerts=1 source_alerts=1 errors=0",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("missing %q in output:\n%s", want, out)
		}
	}
	if strings.Contains(out, "uk.gov.unchanged") {
		t.Errorf("unchanged scheme should not appear in alert lines:\n%s", out)
	}
}

func TestRunCLIRequiresAllowedHostsWhenLiveWithoutOverride(t *testing.T) {
	fixture := writeFixtureFile(t)
	var stdout, stderr bytes.Buffer
	code := run([]string{"--input", fixture, "--live"}, &stdout, &stderr, nil)
	if code != 2 {
		t.Fatalf("exit code = %d, want 2", code)
	}
	if !strings.Contains(stderr.String(), "--allowed-hosts") {
		t.Errorf("expected --allowed-hosts error, got: %s", stderr.String())
	}
}

func TestRunCLIFailOnAlerts(t *testing.T) {
	fixture := writeFixtureFile(t)
	var stdout, stderr bytes.Buffer
	code := run(
		[]string{"--input", fixture, "--as-of", "2026-12-13", "--fail-on-alerts"},
		&stdout,
		&stderr,
		nil,
	)
	if code != 1 {
		t.Fatalf("exit code = %d, want 1", code)
	}
}

type failingWriter struct{}

func (failingWriter) Write([]byte) (int, error) {
	return 0, errors.New("write failed")
}

func TestRunCLITextReportWriteFailureReturns1(t *testing.T) {
	fixture := writeFixtureFile(t)
	var stderr bytes.Buffer
	code := run(
		[]string{"--input", fixture, "--as-of", "2026-12-13"},
		failingWriter{},
		&stderr,
		nil,
	)
	if code != 1 {
		t.Fatalf("exit code = %d, want 1", code)
	}
	if !strings.Contains(stderr.String(), "write report:") {
		t.Errorf("expected write report error on stderr, got: %s", stderr.String())
	}
}

func TestExtractSourceURLsFromRulepack(t *testing.T) {
	path := filepath.Join(t.TempDir(), "rulepack.yaml")
	data := `schema_version: 1
id: test.pack
review_due: 2026-12-20
sources:
  - id: notif
    title: "Official guidelines"
    url: "https://example.org/eligibility#guidance" # keep fragment
    retrieved: 2026-12-04
  - url: 'https://example.org/other#fragment'
official_url: https://example.org/official
source: not-a-url
`
	if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}

	got, err := extractSourceURLsFromRulepack(path)
	if err != nil {
		t.Fatal(err)
	}
	// official_url lives in scheme.yaml, not a rulepack; rpfile.Load
	// sources are the canonical official URLs.
	want := []string{
		"https://example.org/eligibility#guidance",
		"https://example.org/other#fragment",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("extractSourceURLsFromRulepack() = %#v, want %#v", got, want)
	}
}

func TestExtractSourceURLsPreservesFragmentAndStripsWhitespaceComment(t *testing.T) {
	path := filepath.Join(t.TempDir(), "rulepack.yaml")
	data := `schema_version: 1
id: test.pack
sources:
  - url: "https://example.org/page#section"
  - url: https://example.org/page # note
`
	if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}

	got, err := extractSourceURLsFromRulepack(path)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{
		"https://example.org/page#section",
		"https://example.org/page",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("extractSourceURLsFromRulepack() = %#v, want %#v", got, want)
	}
}

func TestExtractSourceURLsFromRulepackListItem(t *testing.T) {
	path := filepath.Join(t.TempDir(), "rulepack.yaml")
	data := `schema_version: 1
id: test.pack
sources:
  - url: https://example.org/list-item
`
	if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}

	got, err := extractSourceURLsFromRulepack(path)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"https://example.org/list-item"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("extractSourceURLsFromRulepack() = %#v, want %#v", got, want)
	}
}

func TestRunReturnsFailureAfterWritingRulepackError(t *testing.T) {
	var stdout, stderr bytes.Buffer
	code := run(
		[]string{"-rulepacks=" + filepath.Join(t.TempDir(), "missing.yaml")},
		&stdout,
		&stderr,
	)

	if code != 1 {
		t.Fatalf("run() exit code = %d, want 1", code)
	}
	if !strings.Contains(stdout.String(), "[]") {
		t.Fatalf("run() stdout = %q, want written results", stdout.String())
	}
	if !strings.Contains(stderr.String(), "error loading rulepack") {
		t.Fatalf("run() stderr = %q, want rulepack error", stderr.String())
	}
}

func TestRunWatchStateDiffAndFailOnAlert(t *testing.T) {
	dir := t.TempDir()
	pack := filepath.Join(dir, "pack.yaml")
	data := "schema_version: 1\nid: test.pack\nreview_due: 2027-06-01\nsources:\n  - id: official\n    url: \"https://example.org/page\"\n"
	if err := os.WriteFile(pack, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	state := filepath.Join(dir, "state.json")
	fetcher := stubFetcher{digests: map[string]string{
		"https://example.org/page": monitor.NormalizeAndHash("v1"),
	}}
	var stdout, stderr bytes.Buffer
	code := run([]string{"--rulepacks", pack, "--state", state, "--fail-on-alert", "--per-host-delay", "0"}, &stdout, &stderr, fetcher)
	if code != 1 {
		t.Fatalf("first run exit = %d, want 1 (new-source alert), stderr=%s out=%s", code, stderr.String(), stdout.String())
	}
	if !strings.Contains(stdout.String(), `"type": "new"`) {
		t.Fatalf("missing new alert in %s", stdout.String())
	}
	stdout.Reset()
	code = run([]string{"--rulepacks", pack, "--state", state, "--fail-on-alert", "--per-host-delay", "0"}, &stdout, &stderr, fetcher)
	if code != 0 {
		t.Fatalf("second run exit = %d, want 0 (unchanged), out=%s", code, stdout.String())
	}
}
