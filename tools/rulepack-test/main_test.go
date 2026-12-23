package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/SynthReaper/Kenri/packages/engine"
	"github.com/SynthReaper/Kenri/packages/engine/rpfile"
)

func TestMutateValueCoversTypes(t *testing.T) {
	cases := []struct {
		name string
		orig any
		typ  string
		want int
	}{
		{"bool", true, "bool", 1},
		{"int64 money cap", int64(800000), "money", 2},
		{"float", 2.5, "decimal", 4},
		{"money", engine.Money{Amount: 100, Currency: "INR"}, "money", 2},
		{"decimal", engine.Decimal{Scaled: 15, Scale: 1}, "decimal", 2},
		{"date", "2026-04-01", "date", 2},
		{"decimal string", "1.5", "decimal", 2},
		{"plain string untouched", "general", "enum", 0},
		{"nan untouched", nan(), "decimal", 0},
	}
	for _, c := range cases {
		if got := mutateValue(c.orig, c.typ); len(got) != c.want {
			t.Errorf("%s: got %v, want %d mutants", c.name, got, c.want)
		}
	}
	if got := mutateValue("2026-04-01", "date"); got[0] != "2026-03-31" || got[1] != "2026-04-02" {
		t.Errorf("date mutants = %v", got)
	}
	if got := mutateValue(engine.Money{Amount: 100, Currency: "INR"}, "money"); got[1] != (engine.Money{Amount: 101, Currency: "INR"}) {
		t.Errorf("money mutants = %v", got)
	}
}

func nan() float64 {
	z := 0.0
	return z / z
}

const sampleYAML = `schema_version: 1
id: in.example.x
version: 0.1.0
status: draft
jurisdiction: IN
authority: "Example"
effective:
  from: 2026-04-01
inputs:
  - id: income
    type: money
    currency: INR
    mutable: true
  - id: enrolled
    type: bool
    mutable: true
parameters:
  - id: income_cap
    type: money
    currency: INR
    values:
      - from: 2026-04-01
        value: 100
    source: notif
    clause: "4(b)"
criteria:
  - id: income-cap
    kind: exclude
    when: "income > income_cap"
    source: notif
    clause: "4(b)"
  - id: enrolled
    kind: require
    when: "enrolled"
    source: notif
    clause: "3(c)"
tests:
  - name: missing income needs info
    as_of: 2026-06-01
    given:
      enrolled: true
    expect: needs_info
    expect_missing: [income]
    expect_criteria:
      income-cap: unknown
      enrolled: true
  - name: at cap eligible
    as_of: 2026-06-01
    given:
      income: 100
      enrolled: true
    expect: eligible
    expect_missing: []
`

func loadSample(t *testing.T) *rpfile.Document {
	t.Helper()
	path := filepath.Join(t.TempDir(), "0.1.0.yaml")
	if err := os.WriteFile(path, []byte(sampleYAML), 0o600); err != nil {
		t.Fatal(err)
	}
	doc, err := rpfile.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	return doc
}

func TestCheckTestCaseVerifiesMissingAndCriteria(t *testing.T) {
	doc := loadSample(t)
	for _, tc := range doc.Tests {
		if problems := checkTestCase(doc, tc); len(problems) != 0 {
			t.Errorf("%s: %v", tc.Name, problems)
		}
	}
	// Parser must not leak expect_criteria entries into given.
	if _, leaked := doc.Tests[0].Given["income-cap"]; leaked {
		t.Fatal("expect_criteria leaked into given")
	}

	bad := doc.Tests[0]
	bad.ExpectMissing = []string{"enrolled"}
	bad.ExpectCriteria = map[string]string{"enrolled": "false", "nope": "true"}
	joined := strings.Join(checkTestCase(doc, bad), "\n")
	for _, want := range []string{"missing_inputs", `criterion "enrolled"=false, got true`, "no such criterion"} {
		if !strings.Contains(joined, want) {
			t.Errorf("missing %q in %q", want, joined)
		}
	}
}

func TestSurvivingMutantsKilledByBoundaryTest(t *testing.T) {
	doc := loadSample(t)
	stats := survivingMutantsWithStats(doc)
	if stats.total == 0 {
		t.Fatal("expected parameter, operator, and effective-date mutants to be generated")
	}
	if stats.total != 5 || stats.killed != 2 || len(stats.survived) != 3 {
		t.Fatalf("unexpected mutant stats: total=%d killed=%d survived=%d (%v)", stats.total, stats.killed, len(stats.survived), stats.survived)
	}
	foundParamSurv := false
	for _, s := range stats.survived {
		if strings.Contains(s, "100") && strings.Contains(s, "101") {
			foundParamSurv = true
			break
		}
	}
	if !foundParamSurv {
		t.Fatalf("expected 100 -> 101 parameter mutant to survive, got %v", stats.survived)
	}
	// Original value, criterion operator, and effective.from must all be restored.
	if got := doc.Rulepack.Parameters[0].Values[0].Value; got != int64(100) {
		t.Fatalf("param not restored: %v", got)
	}
	if got := doc.Rulepack.Criteria[0].When; got != "income > income_cap" {
		t.Fatalf("criterion expression not restored: %q", got)
	}
	if got := doc.Rulepack.Effective.From; got != "2026-04-01" {
		t.Fatalf("effective.from not restored: %q", got)
	}
}

func TestOperatorMutantsCoversPairsAndSkipsStrings(t *testing.T) {
	cases := []struct {
		expr string
		from string
		to   string
	}{
		{"a < b", "<", "<="},
		{"a <= b", "<=", "<"},
		{"a > b", ">", ">="},
		{"a >= b", ">=", ">"},
		{"a == b", "==", "!="},
		{"a != b", "!=", "=="},
	}
	for _, tc := range cases {
		muts := operatorMutants(tc.expr)
		if len(muts) != 1 || muts[0].from != tc.from || muts[0].to != tc.to {
			t.Errorf("%q: got %+v, want %s -> %s", tc.expr, muts, tc.from, tc.to)
		}
	}
	if muts := operatorMutants(`label == "a < b"`); len(muts) != 1 || muts[0].from != "==" {
		t.Fatalf("string literal operator must not be mutated: %+v", muts)
	}
	// The engine tokenizer does not treat backslash as an escape inside strings.
	for _, expr := range []string{`path == "C:\" && a < b`, `path == 'C:\' && a < b`} {
		muts := operatorMutants(expr)
		if len(muts) != 2 || muts[0].from != "==" || muts[1].from != "<" {
			t.Fatalf("%q: trailing backslash must not keep string open, got %+v", expr, muts)
		}
	}
}

func TestShiftISODateBoundaries(t *testing.T) {
	got := shiftISODate("2024-03-01")
	if len(got) != 2 || got[0] != "2024-02-29" || got[1] != "2024-03-02" {
		t.Fatalf("leap year boundary = %v", got)
	}
	got = shiftISODate("2026-01-01")
	if len(got) != 2 || got[0] != "2025-12-31" || got[1] != "2026-01-02" {
		t.Fatalf("year boundary = %v", got)
	}
	for _, bad := range []string{"", "   ", "2026-02-30", "invalid"} {
		if got := shiftISODate(bad); len(got) != 0 {
			t.Errorf("expected no mutants for invalid date %q, got %v", bad, got)
		}
	}
}

func TestSurvivingMutantsNilDocumentSafe(t *testing.T) {
	stats := survivingMutantsWithStats(nil)
	if stats.total != 0 || stats.killed != 0 || len(stats.survived) != 0 {
		t.Fatalf("expected zero stats for nil document, got %+v", stats)
	}
}
