package engine

import "testing"

func FuzzParseExpr(f *testing.F) {
	seeds := []string{
		"annual_family_income > income_cap",
		"age >= 17 and enrolled",
		"not (a == 1 or b in [1, 2, 3])",
		"years_between(dob, as_of) >= 18",
		"(((",
		"",
	}
	for _, s := range seeds {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, src string) {
		ast, err := parseExpr(src)
		if err == nil && ast != nil {
			ctx := &evalCtx{env: map[string]any{"as_of": "2026-06-01"}}
			_, _ = ctx.eval(ast)
		}
	})
}

func FuzzEvaluate(f *testing.F) {
	f.Add(int64(800000), true, "2026-06-01")
	f.Add(int64(-1), false, "2026-03-31")
	f.Fuzz(func(t *testing.T, income int64, enrolled bool, asOf string) {
		rp := sampleRulepack()
		_, _ = Evaluate(rp, Inputs{
			"dob":                  "2007-01-01",
			"annual_family_income": income,
			"enrolled":             enrolled,
		}, asOf, Options{IncludeHints: true})
	})
}

func FuzzParseDecimal(f *testing.F) {
	seeds := []string{
		"",
		"0",
		"0.0",
		"12",
		"12.5",
		".5",
		"0.123456789",
		"0.1234567890",
		"12.",
		"1.2.3",
		"-1.5",
		"9223372036854775807",
		"9223372036854775808",
		"abc",
	}
	for _, s := range seeds {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, raw string) {
		d, err := ParseDecimal(raw)
		if err == nil {
			_ = d.String()
			_ = d.Normalize()
			_, _ = d.Neg()
		}
	})
}

func FuzzDecimalArith(f *testing.F) {
	f.Add(int64(100), 2, int64(25), 1)
	f.Add(int64(0), 0, int64(0), 0)
	f.Add(int64(-9223372036854775808), 0, int64(-1), 0)
	f.Add(int64(9223372036854775807), 0, int64(1), 0)
	f.Fuzz(func(t *testing.T, aScaled int64, aScale int, bScaled int64, bScale int) {
		if aScale < 0 {
			aScale = -aScale
		}
		if bScale < 0 {
			bScale = -bScale
		}
		aScale %= MaxDecimalScale + 1
		bScale %= MaxDecimalScale + 1
		a := Decimal{Scaled: aScaled, Scale: aScale}
		b := Decimal{Scaled: bScaled, Scale: bScale}
		_, _ = AddDecimal(a, b)
		_, _ = SubDecimal(a, b)
		_, _ = MulDecimal(a, b)
		_, _ = DivDecimal(a, b)
		_ = CompareDecimal(a, b)
	})
}

func FuzzCompileCycle(f *testing.F) {
	f.Add("a", "b", "c", "a")
	f.Add("a", "a", "b", "1")
	f.Add("a", "b + 1", "c", "a + 2")
	f.Fuzz(func(t *testing.T, id1, expr1, id2, expr2 string) {
		rp := &Rulepack{
			ID:        "fuzz.cycle",
			Version:   "0.1.0",
			Status:    "draft",
			Effective: EffectiveInterval{From: "2020-01-01"},
			Derived: []DerivedSpec{
				{ID: id1, Expr: expr1},
				{ID: id2, Expr: expr2},
			},
			Criteria: []Criterion{
				{ID: "c1", Kind: "require", When: "true"},
			},
		}
		_, _ = Compile(rp)
	})
}

func FuzzParseISODate(f *testing.F) {
	seeds := []string{
		"",
		"2026-06-01",
		"2024-02-29",
		"2026-02-29",
		"2026-13-01",
		"2026-00-10",
		"2026/06/01",
		"0001-01-01",
		"9999-12-31",
		"not-a-date",
	}
	for _, s := range seeds {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, s string) {
		_, _, _, _ = parseISODate(s)
	})
}
