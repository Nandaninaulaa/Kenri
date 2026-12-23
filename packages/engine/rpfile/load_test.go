package rpfile

import (
	"github.com/SynthReaper/Kenri/packages/engine"
	"os"
	"path/filepath"
	"testing"
)

func TestLoadAndLintExampleRulepack(t *testing.T) {
	p := filepath.Join("..", "..", "..", "rulepacks", "in", "example", "merit-scholarship", "0.2.0.yaml")
	doc, err := Load(p)
	if err != nil {
		t.Fatalf("load failed: %v", err)
	}
	if errs := Lint(doc); len(errs) != 0 {
		t.Fatalf("unexpected lint errors: %v", errs)
	}
	if len(doc.Tests) != 6 {
		t.Fatalf("expected 6 tests, got %d", len(doc.Tests))
	}
	for _, tc := range doc.Tests {
		dec, err := engine.Evaluate(&doc.Rulepack, tc.Given, tc.AsOf, engine.Options{})
		if err != nil {
			t.Fatalf("evaluate %q failed: %v", tc.Name, err)
		}
		if string(dec.Outcome) != tc.Expect {
			t.Fatalf("test %q: expected %s, got %s", tc.Name, tc.Expect, dec.Outcome)
		}
	}
}

func TestLintDetectsUnknownIdentifierAndOverlap(t *testing.T) {
	bad := &Document{
		Rulepack: engine.Rulepack{
			SchemaVersion: 1,
			ID:            "in.example.bad",
			Version:       "0.1.0",
			Effective:     engine.EffectiveInterval{From: "2026-01-01"},
			Inputs:        []engine.InputSpec{{ID: "income", Type: "money"}},
			Criteria:      []engine.Criterion{{ID: "c1", Kind: "require", When: "unknown_var > 0"}},
		},
		Tests: []TestCase{{Name: "t", AsOf: "2026-02-01", Expect: "needs_info"}},
	}
	if errs := Lint(bad); len(errs) == 0 {
		t.Fatal("expected unknown identifier lint error")
	}

	d1 := &Document{Rulepack: engine.Rulepack{ID: "s1", Version: "0.1.0", Effective: engine.EffectiveInterval{From: "2026-01-01"}}}
	d2 := &Document{Rulepack: engine.Rulepack{ID: "s1", Version: "0.2.0", Effective: engine.EffectiveInterval{From: "2026-06-01"}}}
	if errs := LintCorpus([]*Document{d1, d2}); len(errs) == 0 {
		t.Fatal("expected overlapping effective interval error")
	}
}
func TestLoadFreshnessMetadata(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "rulepack.yaml")

	data := `
schema_version: 1
id: test.freshness
version: 0.1.0
status: draft
review_due: 2027-01-01
provenance:
  review_by: 2027-02-01
sources:
  - id: first
    title: "Official source"
    url: "https://example.gov.in/benefit"
    snapshot_sha256: "abc123"
    retrieved: 2026-12-01
  - id: second
    url: "https://example.gov.in/updates"
`

	if err := os.WriteFile(
		path, []byte(data), 0600,
	); err != nil {
		t.Fatal(err)
	}

	doc, err := Load(path)

	if err != nil {
		t.Fatal(err)
	}

	if doc.ReviewDue != "2027-01-01" {
		t.Errorf(
			"unexpected review_due: %s",
			doc.ReviewDue,
		)
	}

	if doc.ReviewDeadline() != "2027-02-01" {
		t.Errorf(
			"unexpected review deadline: %s",
			doc.ReviewDeadline(),
		)
	}

	if len(doc.Sources) != 2 {
		t.Fatalf(
			"expected 2 sources, got %d",
			len(doc.Sources),
		)
	}

	first := doc.Sources[0]

	if first.ID != "first" ||
		first.Title != "Official source" ||
		first.URL != "https://example.gov.in/benefit" ||
		first.SnapshotSHA256 != "abc123" ||
		first.Retrieved != "2026-12-01" {
		t.Errorf("unexpected source: %+v", first)
	}

	if doc.Sources[1].ID != "second" ||
		doc.Sources[1].URL != "https://example.gov.in/updates" ||
		doc.Sources[1].SnapshotSHA256 != "" {
		t.Errorf(
			"unexpected second source: %+v",
			doc.Sources[1],
		)
	}
}

func TestLoadParameterSunsetDate(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "rulepack.yaml")
	data := `
schema_version: 1
id: test.sunset
version: 0.1.0
status: draft
effective:
  from: 2026-01-01
inputs:
  - id: income
    type: money
parameters:
  - id: income_cap
    type: money
    values:
      - from: 2026-01-01
        to: 2026-06-30
        value: 1000
    source: notif
    clause: "1"
criteria:
  - id: cap
    kind: exclude
    when: "income > income_cap"
    source: notif
    clause: "1"
tests:
  - name: inside window
    as_of: 2026-06-30
    given:
      income: 900
    expect: eligible
`
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	doc, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(doc.Rulepack.Parameters) != 1 || len(doc.Rulepack.Parameters[0].Values) != 1 {
		t.Fatalf("expected one parameter value, got %+v", doc.Rulepack.Parameters)
	}
	pv := doc.Rulepack.Parameters[0].Values[0]
	if pv.From != "2026-01-01" || pv.To != "2026-06-30" {
		t.Fatalf("expected inclusive sunset dates, got %+v", pv)
	}
	if errs := Lint(doc); len(errs) != 0 {
		t.Fatalf("unexpected lint errors: %v", errs)
	}

	doc.Rulepack.Parameters[0].Values[0].To = "2025-12-31"
	if errs := Lint(doc); len(errs) == 0 {
		t.Fatal("expected lint error when sunset precedes from")
	}
}

func TestReviewDeadline(t *testing.T) {
	tests := []struct {
		name      string
		reviewBy  string
		reviewDue string
		want      string
	}{
		{
			name:      "legacy_review_due",
			reviewDue: "2027-01-01",
			want:      "2027-01-01",
		},
		{
			name:     "review_by",
			reviewBy: "2027-02-01",
			want:     "2027-02-01",
		},
		{
			name:      "review_by_preferred",
			reviewBy:  "2027-02-01",
			reviewDue: "2027-01-01",
			want:      "2027-02-01",
		},
		{
			name: "missing_deadline",
			want: "",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			doc := Document{
				ReviewBy:  tt.reviewBy,
				ReviewDue: tt.reviewDue,
			}

			if got := doc.ReviewDeadline(); got != tt.want {
				t.Errorf(
					"got %q, want %q",
					got,
					tt.want,
				)
			}
		})
	}
}
