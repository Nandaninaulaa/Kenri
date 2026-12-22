package engine

import (
	"math"
	"testing"
)

func TestComputeHintsRanksNearestIntegerThreshold(t *testing.T) {
	rp := sampleRulepack()
	dec, err := Evaluate(rp, Inputs{
		"dob":                  "2007-01-01",
		"annual_family_income": 800001,
		"enrolled":             true,
	}, "2026-06-01", Options{IncludeHints: true})
	if err != nil {
		t.Fatal(err)
	}
	if dec.Outcome != OutcomeIneligible {
		t.Fatalf("expected ineligible, got %s", dec.Outcome)
	}
	if len(dec.Hints) != 1 {
		t.Fatalf("expected one ranked hint, got %+v", dec.Hints)
	}
	if dec.Hints[0].Field != "annual_family_income" {
		t.Fatalf("expected income hint, got %+v", dec.Hints[0])
	}
	if dec.Hints[0].Change != "at_most" {
		t.Fatalf("expected at_most hint, got %+v", dec.Hints[0])
	}
	if n, ok := toInt64(dec.Hints[0].Value); !ok || n != 800000 {
		t.Fatalf("nearest restoring value should be the income cap, got %#v", dec.Hints[0].Value)
	}
}

func TestComputeHintsHandlesDecimalParameters(t *testing.T) {
	rp := &Rulepack{
		SchemaVersion: 1,
		ID:            "in.example.decimal-cap",
		Version:       "0.1.0",
		Status:        "draft",
		Jurisdiction:  "IN",
		Authority:     "Example Board (synthetic)",
		Effective:     EffectiveInterval{From: "2026-01-01"},
		Inputs: []InputSpec{
			{ID: "score", Type: "decimal", Mutable: true},
		},
		Parameters: []ParameterSpec{
			{
				ID:     "score_cap",
				Type:   "decimal",
				Values: []ParameterValue{{From: "2026-01-01", Value: Decimal{Scaled: 25, Scale: 1}}},
				Source: "notif",
				Clause: "1",
			},
		},
		Criteria: []Criterion{
			{ID: "cap", Kind: "exclude", When: "score > score_cap", Source: "notif", Clause: "1"},
		},
	}

	over := Decimal{Scaled: 26, Scale: 1}
	dec, err := Evaluate(rp, Inputs{"score": over}, "2026-06-01", Options{IncludeHints: true})
	if err != nil {
		t.Fatal(err)
	}
	if dec.Outcome != OutcomeIneligible {
		t.Fatalf("expected ineligible, got %s", dec.Outcome)
	}
	if len(dec.Hints) != 1 {
		t.Fatalf("expected a decimal hint, got %+v", dec.Hints)
	}
	got, ok := numericAsDecimal(dec.Hints[0].Value)
	if !ok || CompareDecimal(got, Decimal{Scaled: 25, Scale: 1}) != 0 {
		t.Fatalf("expected hint at 2.5, got %#v", dec.Hints[0].Value)
	}
	if dec.Hints[0].Change != "at_most" {
		t.Fatalf("expected at_most, got %s", dec.Hints[0].Change)
	}
}

func TestComputeHintsFindsCoupledTwoVariableChange(t *testing.T) {
	rp := &Rulepack{
		SchemaVersion: 1,
		ID:            "in.example.coupled-caps",
		Version:       "0.1.0",
		Status:        "draft",
		Jurisdiction:  "IN",
		Authority:     "Example Board (synthetic)",
		Effective:     EffectiveInterval{From: "2026-01-01"},
		Inputs: []InputSpec{
			{ID: "income", Type: "money", Mutable: true},
			{ID: "savings", Type: "money", Mutable: true},
		},
		Parameters: []ParameterSpec{
			{ID: "income_cap", Type: "money", Values: []ParameterValue{{From: "2026-01-01", Value: 10000}}, Source: "notif", Clause: "1"},
			{ID: "savings_cap", Type: "money", Values: []ParameterValue{{From: "2026-01-01", Value: 5000}}, Source: "notif", Clause: "2"},
		},
		Criteria: []Criterion{
			{ID: "income", Kind: "exclude", When: "income > income_cap", Source: "notif", Clause: "1"},
			{ID: "savings", Kind: "exclude", When: "savings > savings_cap", Source: "notif", Clause: "2"},
		},
	}

	in := Inputs{"income": 12000, "savings": 7000}
	base, err := Evaluate(rp, in, "2026-06-01", Options{})
	if err != nil {
		t.Fatal(err)
	}
	if base.Outcome != OutcomeIneligible {
		t.Fatalf("expected ineligible, got %s", base.Outcome)
	}

	incomeOnly, _ := Evaluate(rp, Inputs{"income": 10000, "savings": 7000}, "2026-06-01", Options{})
	savingsOnly, _ := Evaluate(rp, Inputs{"income": 12000, "savings": 5000}, "2026-06-01", Options{})
	if incomeOnly.Outcome == OutcomeEligible || savingsOnly.Outcome == OutcomeEligible {
		t.Fatal("fixture must require both inputs to change")
	}

	dec, err := Evaluate(rp, in, "2026-06-01", Options{IncludeHints: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(dec.Hints) != 1 {
		t.Fatalf("expected one coupled hint, got %+v", dec.Hints)
	}
	hint := dec.Hints[0]
	if hint.Field == "" || hint.Field2 == "" {
		t.Fatalf("expected a two-field hint, got %+v", hint)
	}
	if hint.Field == hint.Field2 {
		t.Fatalf("coupled hint must name two fields, got %+v", hint)
	}

	restored := Inputs{"income": 12000, "savings": 7000}
	restored[hint.Field] = hint.Value
	restored[hint.Field2] = hint.Value2
	after, err := Evaluate(rp, restored, "2026-06-01", Options{})
	if err != nil {
		t.Fatal(err)
	}
	if after.Outcome != OutcomeEligible {
		t.Fatalf("coupled hint should restore eligibility, got %s with %+v", after.Outcome, hint)
	}
}

func TestComputeHintsPrefersCloserDecimalCandidate(t *testing.T) {
	rp := &Rulepack{
		SchemaVersion: 1,
		ID:            "in.example.decimal-rank",
		Version:       "0.1.0",
		Status:        "draft",
		Jurisdiction:  "IN",
		Authority:     "Example Board (synthetic)",
		Effective:     EffectiveInterval{From: "2026-01-01"},
		Inputs: []InputSpec{
			{ID: "score", Type: "decimal", Mutable: true},
		},
		Parameters: []ParameterSpec{
			{ID: "floor", Type: "decimal", Values: []ParameterValue{{From: "2026-01-01", Value: Decimal{Scaled: 10, Scale: 1}}}, Source: "notif", Clause: "1"},
			{ID: "cap", Type: "decimal", Values: []ParameterValue{{From: "2026-01-01", Value: Decimal{Scaled: 25, Scale: 1}}}, Source: "notif", Clause: "2"},
		},
		Criteria: []Criterion{
			{ID: "floor", Kind: "require", When: "score >= floor", Source: "notif", Clause: "1"},
			{ID: "cap", Kind: "exclude", When: "score > cap", Source: "notif", Clause: "2"},
		},
	}

	dec, err := Evaluate(rp, Inputs{"score": Decimal{Scaled: 27, Scale: 1}}, "2026-06-01", Options{IncludeHints: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(dec.Hints) != 1 {
		t.Fatalf("expected one hint, got %+v", dec.Hints)
	}
	got, ok := numericAsDecimal(dec.Hints[0].Value)
	if !ok || CompareDecimal(got, Decimal{Scaled: 25, Scale: 1}) != 0 {
		t.Fatalf("closer restoring value is 2.5 rather than 1.0, got %#v", dec.Hints[0].Value)
	}
}

func TestComputeHintsKeepsMaxInt64ThresholdWhenSuccessorOverflows(t *testing.T) {
	rp := &Rulepack{
		SchemaVersion: 1,
		ID:            "in.example.max-floor",
		Version:       "0.1.0",
		Status:        "draft",
		Jurisdiction:  "IN",
		Authority:     "Example Board (synthetic)",
		Effective:     EffectiveInterval{From: "2026-01-01"},
		Inputs: []InputSpec{
			{ID: "x", Type: "int", Mutable: true},
		},
		Parameters: []ParameterSpec{
			{ID: "floor", Type: "int", Values: []ParameterValue{{From: "2026-01-01", Value: int64(math.MaxInt64)}}, Source: "notif", Clause: "1"},
		},
		Criteria: []Criterion{
			{ID: "floor", Kind: "require", When: "x >= floor", Source: "notif", Clause: "1"},
		},
	}

	dec, err := Evaluate(rp, Inputs{"x": int64(math.MaxInt64 - 1)}, "2026-06-01", Options{IncludeHints: true})
	if err != nil {
		t.Fatal(err)
	}
	if dec.Outcome != OutcomeIneligible {
		t.Fatalf("expected ineligible, got %s", dec.Outcome)
	}
	if len(dec.Hints) != 1 {
		t.Fatalf("expected the MaxInt64 threshold to remain a hint, got %+v", dec.Hints)
	}
	n, ok := toInt64(dec.Hints[0].Value)
	if !ok || n != math.MaxInt64 {
		t.Fatalf("expected hint at MaxInt64, got %#v", dec.Hints[0].Value)
	}
}

func TestComputeHintsDoesNotPreferOverflowedDistance(t *testing.T) {
	rp := &Rulepack{
		SchemaVersion: 1,
		ID:            "in.example.overflow-distance",
		Version:       "0.1.0",
		Status:        "draft",
		Jurisdiction:  "IN",
		Authority:     "Example Board (synthetic)",
		Effective:     EffectiveInterval{From: "2026-01-01"},
		Inputs: []InputSpec{
			{ID: "x", Type: "int", Mutable: true},
		},
		Parameters: []ParameterSpec{
			{ID: "floor", Type: "int", Values: []ParameterValue{{From: "2026-01-01", Value: int64(3000000000)}}, Source: "notif", Clause: "1"},
			{ID: "extra", Type: "int", Values: []ParameterValue{{From: "2026-01-01", Value: int64(9223372036854775806)}}, Source: "notif", Clause: "2"},
		},
		Criteria: []Criterion{
			{ID: "floor", Kind: "require", When: "x >= floor", Source: "notif", Clause: "1"},
		},
	}

	dec, err := Evaluate(rp, Inputs{"x": int64(-1)}, "2026-06-01", Options{IncludeHints: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(dec.Hints) != 1 {
		t.Fatalf("expected one ranked hint, got %+v", dec.Hints)
	}
	n, ok := toInt64(dec.Hints[0].Value)
	if !ok || n != 3000000000 {
		t.Fatalf("nearest restoring value should be the floor, got %#v", dec.Hints[0].Value)
	}
}

func TestComputeHintsInlineThresholdAndDate(t *testing.T) {
	for _, tc := range []struct {
		name, typ, expr string
		current, want any
	}{
		{"inline", "int", "x <= 50", int64(51), int64(50)},
		{"negative", "int", "x <= -5", int64(-4), int64(-5)},
		{"date", "date", `x < "2024-03-01"`, "2024-03-02", "2024-02-29"},
		{"age", "date", "years_between(x, as_of) >= 18", "2007-01-02", "2006-03-01"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rp := &Rulepack{
				Effective: EffectiveInterval{From: "2024-01-01"},
				Inputs: []InputSpec{{ID: "x", Type: tc.typ, Mutable: true}},
				Criteria: []Criterion{{ID: "rule", Kind: "require", When: tc.expr}},
			}
			asOf := "2024-03-01"
			in := Inputs{"x": tc.current}
			dec, err := Evaluate(rp, in, asOf, Options{IncludeHints: true})
			if err != nil || dec.Outcome != OutcomeIneligible || len(dec.Hints) != 1 {
				t.Fatalf("expected one restoring hint: %+v, %v", dec, err)
			}
			if !currentEquals(dec.Hints[0].Value, tc.want) {
				t.Fatalf("got %#v, want %#v", dec.Hints[0].Value, tc.want)
			}
			restored, err := Evaluate(rp, Inputs{"x": dec.Hints[0].Value}, asOf, Options{})
			if err != nil || restored.Outcome != OutcomeEligible {
				t.Fatalf("hint did not restore eligibility: %+v, %v", restored, err)
			}
		})
	}
}

func TestCollectNumericThresholdsCompiledExpressions(t *testing.T) {
	rp := &Rulepack{
		Derived: []DerivedSpec{{ID: "d", Expr: "max(-5, 2.0)"}},
		Criteria: []Criterion{{ID: "rule", Kind: "require", When: "d in [2, 7]"}},
	}
	c, err := Compile(rp)
	if err != nil {
		t.Fatal(err)
	}
	got := collectNumericThresholds(c, "2024-03-01")
	want := []int64{-5, 2, 7}
	if len(got) != len(want) {
		t.Fatalf("thresholds: %+v", got)
	}
	for i, n := range want {
		if CompareDecimal(got[i], decimalFromInt(n)) != 0 {
			t.Fatalf("threshold %d: %+v", i, got[i])
		}
	}
}


func TestComputeHintsIgnoresUnrelatedLiteralThresholds(t *testing.T) {
	rp := &Rulepack{
		Effective: EffectiveInterval{From: "2024-01-01"},
		Inputs: []InputSpec{
			{ID: "x", Type: "int", Mutable: true},
			{ID: "y", Type: "int", Mutable: false},
		},
		Parameters: []ParameterSpec{{
			ID: "cap", Type: "int",
			Values: []ParameterValue{{From: "2024-01-01", Value: int64(50)}},
		}},
		Criteria: []Criterion{{
			ID: "condition", Kind: "require",
			When: "x <= cap and y in [91,92,93,94,95,96,97,98]",
		}},
	}
	dec, err := Evaluate(rp, Inputs{"x": int64(100), "y": int64(91)}, "2024-03-01", Options{IncludeHints: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(dec.Hints) != 1 || dec.Hints[0].Field != "x" {
		t.Fatalf("unrelated y literals must not exhaust x candidates: %+v", dec.Hints)
	}
	if n, ok := toInt64(dec.Hints[0].Value); !ok || n != 50 {
		t.Fatalf("expected restoring x=50, got %+v", dec.Hints[0])
	}
}

func TestComputeHintsStrictWholeYearBoundary(t *testing.T) {
	rp := &Rulepack{
		Effective: EffectiveInterval{From: "2024-01-01"},
		Inputs: []InputSpec{{ID: "x", Type: "date", Mutable: true}},
		Criteria: []Criterion{{
			ID: "age", Kind: "require", When: "years_between(x, as_of) > 18",
		}},
	}
	dec, err := Evaluate(rp, Inputs{"x": "2006-03-01"}, "2024-03-01", Options{IncludeHints: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(dec.Hints) != 1 || dec.Hints[0].Value != "2005-03-01" {
		t.Fatalf("expected first 19-year boundary 2005-03-01, got %+v", dec.Hints)
	}
}

func TestComputeHintsMonthEndClamping(t *testing.T) {
	rp := &Rulepack{
		Effective: EffectiveInterval{From: "2024-01-01"},
		Inputs: []InputSpec{{ID: "x", Type: "date", Mutable: true}},
		Criteria: []Criterion{{
			ID: "month", Kind: "require", When: "months_between(x, as_of) == 1",
		}},
	}
	dec, err := Evaluate(rp, Inputs{"x": "2024-03-01"}, "2024-03-31", Options{IncludeHints: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(dec.Hints) != 1 || dec.Hints[0].Value != "2024-02-29" {
		t.Fatalf("expected last valid February day, got %+v", dec.Hints)
	}
}
