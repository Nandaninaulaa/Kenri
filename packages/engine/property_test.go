package engine

import (
	"math"
	"testing"
	"testing/quick"
)

func TestMoneyCurrencyMismatch(t *testing.T) {
	if _, err := CompareMoney(Money{Amount: 100, Currency: "INR"}, Money{Amount: 100, Currency: "USD"}); err == nil {
		t.Fatal("expected currency mismatch error")
	}
	cmp, err := CompareMoney(Money{Amount: 500, Currency: "INR"}, Money{Amount: 800, Currency: "INR"})
	if err != nil || cmp >= 0 {
		t.Fatalf("expected < 0 without error, got cmp=%d err=%v", cmp, err)
	}
}

func TestDeterminismProperty(t *testing.T) {
	rp := sampleRulepack()
	fn := func(income int64, enrolled bool) bool {
		inA := Inputs{"dob": "2007-01-01", "annual_family_income": income, "enrolled": enrolled}
		inB := Inputs{"enrolled": enrolled, "annual_family_income": income, "dob": "2007-01-01"}
		d1, err1 := Evaluate(rp, inA, "2026-06-01", Options{IncludeHints: true})
		d2, err2 := Evaluate(rp, inB, "2026-06-01", Options{IncludeHints: true})
		return err1 == nil && err2 == nil && d1.DecisionDigest == d2.DecisionDigest && d1.Outcome == d2.Outcome
	}
	if err := quick.Check(fn, nil); err != nil {
		t.Fatal(err)
	}
}

func TestMonotonicityProperty(t *testing.T) {
	rp := sampleRulepack()
	fn := func(income int64, enrolled bool) bool {
		partial := Inputs{"annual_family_income": income}
		full := Inputs{"dob": "2007-01-01", "annual_family_income": income, "enrolled": enrolled}
		d1, _ := Evaluate(rp, partial, "2026-06-01", Options{})
		d2, _ := Evaluate(rp, full, "2026-06-01", Options{})
		if d1.Outcome == OutcomeIneligible && d2.Outcome == OutcomeEligible {
			return false
		}
		if d1.Outcome == OutcomeEligible && d2.Outcome == OutcomeIneligible {
			return false
		}
		return true
	}
	if err := quick.Check(fn, nil); err != nil {
		t.Fatal(err)
	}
}

func TestCriterionOrderIndependence(t *testing.T) {
	rp1 := sampleRulepack()
	rp2 := sampleRulepack()
	// Reverse criteria order in rp2.
	for i, j := 0, len(rp2.Criteria)-1; i < j; i, j = i+1, j-1 {
		rp2.Criteria[i], rp2.Criteria[j] = rp2.Criteria[j], rp2.Criteria[i]
	}
	in := Inputs{"dob": "2007-01-01", "annual_family_income": 800001, "enrolled": true}
	d1, _ := Evaluate(rp1, in, "2026-06-01", Options{})
	d2, _ := Evaluate(rp2, in, "2026-06-01", Options{})
	if d1.Outcome != d2.Outcome {
		t.Fatalf("criterion order changed outcome: %s vs %s", d1.Outcome, d2.Outcome)
	}
}

func TestCheckedInt64Arithmetic(t *testing.T) {
	cases := []struct {
		name string
		expr string
		env  map[string]any
		want int64
		fail bool
	}{
		{"add overflow", "a + b", map[string]any{"a": int64(math.MaxInt64), "b": int64(1)}, 0, true},
		{"add underflow", "a + b", map[string]any{"a": int64(math.MinInt64), "b": int64(-1)}, 0, true},
		{"sub underflow", "a - b", map[string]any{"a": int64(math.MinInt64), "b": int64(1)}, 0, true},
		{"sub overflow", "a - b", map[string]any{"a": int64(math.MaxInt64), "b": int64(-1)}, 0, true},
		{"mul overflow", "a * b", map[string]any{"a": int64(math.MaxInt64), "b": int64(2)}, 0, true},
		{"mul minint64 -1", "a * b", map[string]any{"a": int64(math.MinInt64), "b": int64(-1)}, 0, true},
		{"div minint64 -1", "a / b", map[string]any{"a": int64(math.MinInt64), "b": int64(-1)}, 0, true},
		{"div by zero", "a / b", map[string]any{"a": int64(42), "b": int64(0)}, 0, true},
		{"valid boundary add", "a + b", map[string]any{"a": int64(math.MaxInt64 - 1), "b": int64(1)}, math.MaxInt64, false},
		{"valid mul zero", "a * b", map[string]any{"a": int64(math.MinInt64), "b": int64(0)}, 0, false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ast, err := parseExpr(tc.expr)
			if err != nil {
				t.Fatalf("parse %q: %v", tc.expr, err)
			}
			ctx := &evalCtx{env: tc.env}
			got, err := ctx.eval(ast)
			if tc.fail {
				if err == nil {
					t.Fatalf("expected error for %s, got %+v", tc.name, got)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error for %s: %v", tc.name, err)
			}
			if got.val != tc.want {
				t.Fatalf("got %v, want %v", got.val, tc.want)
			}
		})
	}
}

func TestSumDecimalAndOverflow(t *testing.T) {
	ast, err := parseExpr(`sum(members, "share")`)
	if err != nil {
		t.Fatalf("parse sum: %v", err)
	}

	// Decimal aggregation stays exact (0.1 + 0.2 == 0.3).
	d1, _ := ParseDecimal("0.1")
	d2, _ := ParseDecimal("0.2")
	ctx := &evalCtx{
		env: map[string]any{
			"members": []map[string]any{
				{"share": d1},
				{"share": d2},
			},
		},
	}
	res, err := ctx.eval(ast)
	if err != nil {
		t.Fatalf("unexpected sum decimal error: %v", err)
	}
	gotDec, ok := res.val.(Decimal)
	if !ok || gotDec.String() != "0.3" {
		t.Fatalf("expected Decimal 0.3, got %T %v", res.val, res.val)
	}

	// Unnormalized integral Decimal does not overflow needlessly during scale alignment.
	normCtx := &evalCtx{
		env: map[string]any{
			"members": []map[string]any{
				{"share": int64(math.MaxInt64 - 1)},
				{"share": Decimal{Scaled: 10, Scale: 1}},
			},
		},
	}
	normRes, err := normCtx.eval(ast)
	if err != nil {
		t.Fatalf("unexpected sum error for unnormalized integral Decimal: %v", err)
	}
	if normRes.val != int64(math.MaxInt64) {
		t.Fatalf("expected int64 MaxInt64, got %T %v", normRes.val, normRes.val)
	}

	// Decimal overflow returns an error instead of wrapping.
	ovCtx := &evalCtx{
		env: map[string]any{
			"members": []map[string]any{
				{"share": Decimal{Scaled: math.MaxInt64, Scale: 0}},
				{"share": Decimal{Scaled: 1, Scale: 0}},
			},
		},
	}
	if _, err := ovCtx.eval(ast); err == nil {
		t.Fatal("expected Decimal sum overflow error")
	}

	// Integer overflow returns an error instead of wrapping.
	intOvCtx := &evalCtx{
		env: map[string]any{
			"members": []map[string]any{
				{"share": int64(math.MaxInt64)},
				{"share": int64(1)},
			},
		},
	}
	if _, err := intOvCtx.eval(ast); err == nil {
		t.Fatal("expected int64 sum overflow error")
	}
}

func TestDecisionDigestDomainSeparation(t *testing.T) {
	payload := struct {
		A string `json:"a"`
	}{A: "hello"}
	rawHash := sha256HexJSON(payload)
	d1 := sha256HexDomainJSON(decisionDigestDomain, payload)
	d2 := sha256HexDomainJSON("other:domain:v1\x00", payload)
	if d1 == rawHash {
		t.Fatal("decision digest must differ from undomained JSON hash")
	}
	if d1 == d2 {
		t.Fatal("distinct domains must produce distinct digests")
	}
	if d1 != sha256HexDomainJSON(decisionDigestDomain, payload) {
		t.Fatal("domain-separated digest must be deterministic")
	}
}

func TestDecimalAddSubInverseProperty(t *testing.T) {
	fn := func(a int32, b int32) bool {
		da := Decimal{Scaled: int64(a), Scale: 2}
		db := Decimal{Scaled: int64(b), Scale: 2}
		sum, err := AddDecimal(da, db)
		if err != nil {
			return false
		}
		back, err := SubDecimal(sum, db)
		if err != nil {
			return false
		}
		return CompareDecimal(da, back) == 0
	}
	if err := quick.Check(fn, nil); err != nil {
		t.Fatal(err)
	}
}

func TestMoneyComparisonReflexiveProperty(t *testing.T) {
	fn := func(amount int64) bool {
		m := Money{Amount: amount, Currency: "INR"}
		cmp, err := CompareMoney(m, m)
		return err == nil && cmp == 0
	}
	if err := quick.Check(fn, nil); err != nil {
		t.Fatal(err)
	}
}

func TestEvalBinaryMoneyComparison(t *testing.T) {
	cases := []struct {
		name string
		expr string
		env  map[string]any
		want bool
		fail bool
	}{
		{"equal same currency", "a == b", map[string]any{"a": Money{Amount: 500, Currency: "INR"}, "b": Money{Amount: 500, Currency: "INR"}}, true, false},
		{"less same currency", "a < b", map[string]any{"a": Money{Amount: 500, Currency: "INR"}, "b": Money{Amount: 800, Currency: "INR"}}, true, false},
		{"greater same currency", "a > b", map[string]any{"a": Money{Amount: 500, Currency: "INR"}, "b": Money{Amount: 800, Currency: "INR"}}, false, false},
		{"currency mismatch", "a < b", map[string]any{"a": Money{Amount: 500, Currency: "INR"}, "b": Money{Amount: 500, Currency: "USD"}}, false, true},
		{"empty currency", "a < b", map[string]any{"a": Money{Amount: 500, Currency: ""}, "b": Money{Amount: 800, Currency: ""}}, false, true},
		{"money in mismatch", "a in [b]", map[string]any{"a": Money{Amount: 500, Currency: "INR"}, "b": Money{Amount: 500, Currency: "USD"}}, false, true},
		{"money in non-money", "a in [b]", map[string]any{"a": Money{Amount: 500, Currency: "INR"}, "b": int64(500)}, false, true},
		{"money vs int", "a == b", map[string]any{"a": Money{Amount: 500, Currency: "INR"}, "b": int64(500)}, false, true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ast, err := parseExpr(tc.expr)
			if err != nil {
				t.Fatalf("parse %q: %v", tc.expr, err)
			}
			ctx := &evalCtx{env: tc.env}
			got, err := ctx.eval(ast)
			if tc.fail {
				if err == nil {
					t.Fatalf("expected error for %s, got %+v", tc.name, got)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error for %s: %v", tc.name, err)
			}
			if got.val != tc.want {
				t.Fatalf("got %v, want %v", got.val, tc.want)
			}
		})
	}
}
