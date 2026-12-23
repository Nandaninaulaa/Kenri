package rpfile

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/SynthReaper/Kenri/packages/engine"
)

func writeTemp(t *testing.T, data string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "rulepack.yaml")
	if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestLoadPreservesPIIAndParameterCurrency(t *testing.T) {
	path := filepath.Join("..", "..", "..", "rulepacks", "uk", "universal-credit", "0.1.0.yaml")
	doc, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(doc.Rulepack.Inputs) < 2 || doc.Rulepack.Inputs[0].ID != "annual_family_income" {
		t.Fatalf("unexpected inputs: %+v", doc.Rulepack.Inputs)
	}
	if got := doc.Rulepack.Inputs[0].PII; got != "personal" {
		t.Errorf("inputs[0].pii = %q, want %q", got, "personal")
	}
	if got := doc.Rulepack.Inputs[0].Currency; got != "GBP" {
		t.Errorf("inputs[0].currency = %q, want %q", got, "GBP")
	}
	if doc.Rulepack.Inputs[1].PII != "" {
		t.Errorf("inputs[1].pii = %q, want empty", doc.Rulepack.Inputs[1].PII)
	}
	if len(doc.Rulepack.Parameters) != 1 {
		t.Fatalf("unexpected parameters: %+v", doc.Rulepack.Parameters)
	}
	if got := doc.Rulepack.Parameters[0].Currency; got != "GBP" {
		t.Errorf("parameters[0].currency = %q, want %q", got, "GBP")
	}
}

func TestLoadQuotedPIIAndCurrency(t *testing.T) {
	doc, err := Load(writeTemp(t, `
schema_version: 1
id: test.meta
version: 0.1.0
status: draft
effective:
  from: 2026-01-01
inputs:
  - id: income
    type: money
    currency: "GBP"
    pii: "sensitive"
parameters:
  - id: income_cap
    type: money
    currency: 'INR'
    values:
      - from: 2026-01-01
        value: 1000
`))
	if err != nil {
		t.Fatal(err)
	}
	if got := doc.Rulepack.Inputs[0].PII; got != "sensitive" {
		t.Errorf("pii = %q, want %q", got, "sensitive")
	}
	if got := doc.Rulepack.Parameters[0].Currency; got != "INR" {
		t.Errorf("parameter currency = %q, want %q", got, "INR")
	}
}

func TestParseScalarExactDecimals(t *testing.T) {
	dec := func(scaled int64, scale int) engine.Decimal {
		return engine.Decimal{Scaled: scaled, Scale: scale}
	}
	cases := []struct {
		in   string
		want any
	}{
		{"0.1", dec(1, 1)},
		{"1.5", dec(15, 1)},
		{"0.10", dec(1, 1)},
		{".5", dec(5, 1)},
		{"-0.25", dec(-25, 2)},
		{"+2.50", dec(25, 1)},
		{" 3.14159 ", dec(314159, 5)},
		{"42", int64(42)},
		{"-7", int64(-7)},
		{"true", true},
		{"false", false},
		{"2026-04-01", "2026-04-01"},
		{`"1.5"`, "1.5"},
		{"'0.1'", "0.1"},
		{"1e3", float64(1000)},
		{"2.5E-3", float64(0.0025)},
		{"0.1234567891", float64(0.1234567891)},
		{"abc", "abc"},
		{"1.2.3", "1.2.3"},
	}
	for _, c := range cases {
		got := parseScalar(c.in)
		if got != c.want {
			t.Errorf("parseScalar(%q) = %#v (%T), want %#v (%T)", c.in, got, got, c.want, c.want)
		}
	}
}

func TestLoadDecimalParameterAndGivenAreExact(t *testing.T) {
	doc, err := Load(writeTemp(t, `
schema_version: 1
id: test.decimal
version: 0.1.0
status: draft
effective:
  from: 2026-01-01
inputs:
  - id: ratio
    type: decimal
parameters:
  - id: ratio_cap
    type: decimal
    values:
      - from: 2026-01-01
        value: 0.1
    source: notif
    clause: "1"
criteria:
  - id: cap
    kind: exclude
    when: "ratio > ratio_cap"
    source: notif
    clause: "1"
tests:
  - name: at cap
    as_of: 2026-06-01
    given:
      ratio: 0.1
    expect: eligible
  - name: over cap
    as_of: 2026-06-01
    given:
      ratio: 0.2
    expect: ineligible
`))
	if err != nil {
		t.Fatal(err)
	}
	pv := doc.Rulepack.Parameters[0].Values[0].Value
	if d, ok := pv.(engine.Decimal); !ok || d != (engine.Decimal{Scaled: 1, Scale: 1}) {
		t.Fatalf("parameter value = %#v (%T), want Decimal 0.1", pv, pv)
	}
	if len(doc.Tests) != 2 {
		t.Fatalf("expected 2 tests, got %d", len(doc.Tests))
	}
	if g := doc.Tests[1].Given["ratio"]; g != (engine.Decimal{Scaled: 2, Scale: 1}) {
		t.Fatalf("given ratio = %#v (%T), want Decimal 0.2", g, g)
	}

	for _, tc := range doc.Tests {
		res, err := engine.Evaluate(&doc.Rulepack, tc.Given, tc.AsOf, engine.Options{})
		if err != nil {
			t.Fatalf("%s: evaluate: %v", tc.Name, err)
		}
		if string(res.Outcome) != tc.Expect {
			t.Errorf("%s: outcome = %s, want %s", tc.Name, res.Outcome, tc.Expect)
		}
	}
}
