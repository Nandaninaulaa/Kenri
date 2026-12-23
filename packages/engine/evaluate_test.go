package engine

import "testing"

func sampleRulepack() *Rulepack {
	return &Rulepack{
		SchemaVersion: 1,
		ID:            "in.example.merit-scholarship",
		Version:       "0.2.0",
		Status:        "draft",
		Jurisdiction:  "IN",
		Authority:     "Example Education Board (synthetic)",
		Effective:     EffectiveInterval{From: "2026-04-01"},
		Inputs: []InputSpec{
			{ID: "dob", Type: "date", Mutable: false},
			{ID: "annual_family_income", Type: "money", Mutable: true},
			{ID: "enrolled", Type: "bool", Mutable: true},
		},
		Parameters: []ParameterSpec{
			{
				ID:     "income_cap",
				Type:   "money",
				Values: []ParameterValue{{From: "2026-04-01", Value: 800000}},
				Source: "notif",
				Clause: "4(b)",
			},
		},
		Derived: []DerivedSpec{
			{ID: "age", Expr: "years_between(dob, as_of)"},
		},
		Criteria: []Criterion{
			{ID: "income-cap", Kind: "exclude", When: "annual_family_income > income_cap", Source: "notif", Clause: "4(b)", ReasonKey: "r.income_above_cap"},
			{ID: "age-min", Kind: "require", When: "age >= 17", Source: "notif", Clause: "3(a)", ReasonKey: "r.age_below_min"},
			{ID: "enrolled", Kind: "require", When: "enrolled", Source: "notif", Clause: "3(c)", ReasonKey: "r.not_enrolled"},
			{ID: "enrolment-certificate", Kind: "verify", TextKey: "v.enrolment_certificate", Source: "notif", Clause: "5(a)"},
		},
	}
}

func TestEvaluateOutcomesAndDeterminism(t *testing.T) {
	rp := sampleRulepack()

	d1, err := Evaluate(rp, Inputs{"dob": "2007-01-01", "annual_family_income": 800000, "enrolled": true}, "2026-06-01", Options{})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if d1.Outcome != OutcomeEligible {
		t.Fatalf("expected eligible, got %s", d1.Outcome)
	}

	// Byte-identical determinism check (Invariant I1)
	d2, _ := Evaluate(rp, Inputs{"enrolled": true, "annual_family_income": 800000, "dob": "2007-01-01"}, "2026-06-01", Options{})
	if d1.DecisionDigest != d2.DecisionDigest {
		t.Fatalf("decision digest not deterministic: %s vs %s", d1.DecisionDigest, d2.DecisionDigest)
	}

	// Over income cap -> ineligible + counterfactual hints only on mutable inputs
	dOver, _ := Evaluate(rp, Inputs{"dob": "2007-01-01", "annual_family_income": 800001, "enrolled": true}, "2026-06-01", Options{IncludeHints: true})
	if dOver.Outcome != OutcomeIneligible {
		t.Fatalf("expected ineligible, got %s", dOver.Outcome)
	}
	if len(dOver.Hints) != 1 || dOver.Hints[0].Field != "annual_family_income" {
		t.Fatalf("expected hint for annual_family_income, got %+v", dOver.Hints)
	}

	// K3 short-circuit: missing dob & enrolled, but income is over cap -> definite ineligible!
	dDefiniteFail, _ := Evaluate(rp, Inputs{"annual_family_income": 900000}, "2026-06-01", Options{})
	if dDefiniteFail.Outcome != OutcomeIneligible {
		t.Fatalf("K3 failure must stay ineligible even with missing inputs, got %s", dDefiniteFail.Outcome)
	}

	// Missing enrolled -> needs_info with minimal missing_inputs
	dMissing, _ := Evaluate(rp, Inputs{"dob": "2007-01-01", "annual_family_income": 500000}, "2026-06-01", Options{})
	if dMissing.Outcome != OutcomeNeedsInfo || len(dMissing.MissingInputs) != 1 || dMissing.MissingInputs[0] != "enrolled" {
		t.Fatalf("expected needs_info for [enrolled], got %s %v", dMissing.Outcome, dMissing.MissingInputs)
	}

	// Age < 17 -> ineligible
	dYoung, _ := Evaluate(rp, Inputs{"dob": "2012-01-01", "annual_family_income": 500000, "enrolled": true}, "2026-06-01", Options{})
	if dYoung.Outcome != OutcomeIneligible {
		t.Fatalf("expected ineligible for age < 17, got %s", dYoung.Outcome)
	}

	// Before effective date -> not_in_force
	dEarly, _ := Evaluate(rp, Inputs{"dob": "2007-01-01", "annual_family_income": 500000, "enrolled": true}, "2026-03-31", Options{})
	if dEarly.Outcome != OutcomeNotInForce {
		t.Fatalf("expected not_in_force, got %s", dEarly.Outcome)
	}
}

func evalExprForTest(t *testing.T, expr string, env map[string]any) (any, error) {
	t.Helper()
	n, err := parseExpr(expr)
	if err != nil {
		return nil, err
	}
	ctx := &evalCtx{env: env}
	v, err := ctx.eval(n)
	if err != nil {
		return nil, err
	}
	if !v.known {
		return nil, nil
	}
	return v.val, nil
}

func TestUnaryMinusAndDecimalLiterals(t *testing.T) {
	env := map[string]any{"income_offset": int64(250), "rate": Decimal{Scaled: 25, Scale: 3}}
	cases := []struct {
		expr string
		want any
	}{
		{"-5", int64(-5)},
		{"-income_offset", int64(-250)},
		{"-(3 - 10)", int64(7)},
		{"--5", int64(5)},
		{"10 + -3", int64(7)},
		{"-2 * 3", int64(-6)},
		{"0 - -1.5", Decimal{Scaled: 15, Scale: 1}},
		{"1.5 + 1.5", int64(3)},
		{"0.1 + 0.2", Decimal{Scaled: 3, Scale: 1}}, // exact, no float drift
		{"2.50 * 4", int64(10)},
		{"7.5 / 2.5", int64(3)},
		{"1.0 / 4", Decimal{Scaled: 25, Scale: 2}},
		{"rate * 100", Decimal{Scaled: 25, Scale: 1}},
		{".5 + .5", int64(1)},
		{"3.0", Decimal{Scaled: 3, Scale: 0}},
		{"-1.25 < -1", true},
		{"2.5 >= 2.50", true},
		{"1.5 in [1, 1.5, 2]", true},
		{"between(1.5, 1, 2)", true},
		{"min(2.5, 2)", int64(2)},
		{"max(2.5, 2)", Decimal{Scaled: 25, Scale: 1}},
		{"5 / 2", int64(2)}, // integer division unchanged
	}
	for _, tc := range cases {
		got, err := evalExprForTest(t, tc.expr, env)
		if err != nil {
			t.Errorf("%q: unexpected error %v", tc.expr, err)
			continue
		}
		if got != tc.want {
			t.Errorf("%q: got %#v, want %#v", tc.expr, got, tc.want)
		}
	}
}

func TestMalformedNumericLiterals(t *testing.T) {
	for _, expr := range []string{"1.", "1.2.3", "1abc", "1.5e3", "0.1234567891", "-true", "-\"x\"", "1.5 / 0", "1.5 / 0.0"} {
		if _, err := evalExprForTest(t, expr, nil); err == nil {
			t.Errorf("%q: expected error, got none", expr)
		}
	}
}

func TestParseDecimalExactness(t *testing.T) {
	d, err := ParseDecimal("0.1")
	if err != nil || d != (Decimal{Scaled: 1, Scale: 1}) || d.String() != "0.1" {
		t.Fatalf("ParseDecimal(0.1) = %+v, %v", d, err)
	}
	if _, err := ParseDecimal("99999999999999999999.5"); err == nil {
		t.Fatal("expected out-of-range error")
	}
	sum, err := AddDecimal(Decimal{Scaled: 1, Scale: 1}, Decimal{Scaled: 2, Scale: 1})
	if err != nil || sum.String() != "0.3" {
		t.Fatalf("0.1+0.2 = %v, %v", sum, err)
	}
}

// A caller input named "as_of" must not override the evaluation date that the
// engine binds to as_of (issue #284): years_between(dob, as_of) and the
// decision digest must match an evaluation without that input.
func TestEvaluateIgnoresCallerSuppliedAsOf(t *testing.T) {
	compiled, err := Compile(sampleRulepack())
	if err != nil {
		t.Fatalf("compile: %v", err)
	}
	// Age 16 on 2026-06-01, so age-min fails without the override.
	base := Inputs{"dob": "2009-06-02", "annual_family_income": 500000, "enrolled": true}
	want, err := compiled.Evaluate(base, "2026-06-01", Options{})
	if err != nil {
		t.Fatalf("evaluate: %v", err)
	}
	if want.Outcome != OutcomeIneligible {
		t.Fatalf("expected ineligible without override, got %s", want.Outcome)
	}

	for _, override := range []string{"2030-01-01", "1999-01-01"} {
		in := Inputs{"as_of": override}
		for k, v := range base {
			in[k] = v
		}
		got, err := compiled.Evaluate(in, "2026-06-01", Options{})
		if err != nil {
			t.Fatalf("evaluate with as_of %s: %v", override, err)
		}
		if got.Outcome != want.Outcome {
			t.Errorf("as_of %s: outcome %s, want %s", override, got.Outcome, want.Outcome)
		}
		if got.DecisionDigest != want.DecisionDigest {
			t.Errorf("as_of %s: decision digest changed", override)
		}
		if got.AsOf != "2026-06-01" {
			t.Errorf("as_of %s: Decision.AsOf = %s", override, got.AsOf)
		}
		if in["as_of"] != override {
			t.Errorf("caller's inputs were modified")
		}
	}
}
