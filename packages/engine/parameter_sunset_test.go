package engine

import "testing"

func sunsetRulepack(to string) *Rulepack {
	return &Rulepack{
		SchemaVersion: 1,
		ID:            "in.example.temp-benefit",
		Version:       "0.1.0",
		Status:        "draft",
		Jurisdiction:  "IN",
		Authority:     "Example Welfare Board (synthetic)",
		Effective:     EffectiveInterval{From: "2026-01-01"},
		Inputs: []InputSpec{
			{ID: "income", Type: "money", Mutable: true},
		},
		Parameters: []ParameterSpec{
			{
				ID:   "income_cap",
				Type: "money",
				Values: []ParameterValue{
					{From: "2026-01-01", To: to, Value: 1000},
				},
				Source: "notif",
				Clause: "2(a)",
			},
		},
		Criteria: []Criterion{
			{ID: "cap", Kind: "exclude", When: "income > income_cap", Source: "notif", Clause: "2(a)"},
		},
	}
}

func TestResolveParameterValueEmptyToKeepsBackwardCompatibility(t *testing.T) {
	p := ParameterSpec{
		ID: "income_cap",
		Values: []ParameterValue{
			{From: "2026-04-01", Value: 800000},
		},
	}
	if _, ok := resolveParameterValue(p, "2026-03-31"); ok {
		t.Fatal("value must stay inactive before from")
	}
	got, ok := resolveParameterValue(p, "2026-04-01")
	if !ok || got != 800000 {
		t.Fatalf("from date: got %v ok=%v", got, ok)
	}
	got, ok = resolveParameterValue(p, "2027-12-31")
	if !ok || got != 800000 {
		t.Fatalf("empty to must remain in force, got %v ok=%v", got, ok)
	}
}

func TestResolveParameterValueHonorsInclusiveSunset(t *testing.T) {
	p := ParameterSpec{
		ID: "income_cap",
		Values: []ParameterValue{
			{From: "2026-01-01", To: "2026-06-30", Value: 1000},
		},
	}
	cases := []struct {
		asOf string
		want bool
	}{
		{"2025-12-31", false},
		{"2026-01-01", true},
		{"2026-06-30", true},
		{"2026-07-01", false},
	}
	for _, tc := range cases {
		got, ok := resolveParameterValue(p, tc.asOf)
		if ok != tc.want {
			t.Errorf("asOf %s: active=%v, want %v (value=%v)", tc.asOf, ok, tc.want, got)
		}
		if tc.want && got != 1000 {
			t.Errorf("asOf %s: got value %v", tc.asOf, got)
		}
	}
}

func TestResolveParameterValueLaterWindowOverridesUntilSunset(t *testing.T) {
	p := ParameterSpec{
		ID: "income_cap",
		Values: []ParameterValue{
			{From: "2026-01-01", Value: 1000},
			{From: "2026-04-01", To: "2026-06-30", Value: 1500},
		},
	}
	got, ok := resolveParameterValue(p, "2026-03-31")
	if !ok || got != 1000 {
		t.Fatalf("before temporary window: got %v ok=%v", got, ok)
	}
	got, ok = resolveParameterValue(p, "2026-04-01")
	if !ok || got != 1500 {
		t.Fatalf("temporary window start: got %v ok=%v", got, ok)
	}
	got, ok = resolveParameterValue(p, "2026-06-30")
	if !ok || got != 1500 {
		t.Fatalf("temporary window end: got %v ok=%v", got, ok)
	}
	got, ok = resolveParameterValue(p, "2026-07-01")
	if !ok || got != 1000 {
		t.Fatalf("after sunset the earlier open-ended value should resume, got %v ok=%v", got, ok)
	}
}

func TestEvaluateUsesParameterSunsetDates(t *testing.T) {
	rp := sunsetRulepack("2026-06-30")
	in := Inputs{"income": 900}

	onEnd, err := Evaluate(rp, in, "2026-06-30", Options{})
	if err != nil {
		t.Fatal(err)
	}
	if onEnd.Outcome != OutcomeEligible {
		t.Fatalf("inclusive sunset date should stay eligible, got %s", onEnd.Outcome)
	}

	after, err := Evaluate(rp, in, "2026-07-01", Options{})
	if err != nil {
		t.Fatal(err)
	}
	if after.Outcome != OutcomeNeedsInfo {
		t.Fatalf("day after sunset should leave the parameter unresolved, got %s", after.Outcome)
	}

	openEnded := sunsetRulepack("")
	still, err := Evaluate(openEnded, in, "2026-07-01", Options{})
	if err != nil {
		t.Fatal(err)
	}
	if still.Outcome != OutcomeEligible {
		t.Fatalf("empty to must keep evaluating after from, got %s", still.Outcome)
	}
}

func TestResolveParameterValueRejectsInvalidSunset(t *testing.T) {
	p := ParameterSpec{
		ID: "income_cap",
		Values: []ParameterValue{
			{From: "2026-01-01", To: "2026-02-31", Value: 1000},
		},
	}
	if _, ok := resolveParameterValue(p, "2026-02-01"); ok {
		t.Fatal("invalid sunset date must not keep the value active")
	}
}

func TestResolveParameterValueComparesUnpaddedSunsetByCalendar(t *testing.T) {
	p := ParameterSpec{
		ID: "income_cap",
		Values: []ParameterValue{
			{From: "2026-01-01", Value: 1000},
			{From: "2026-04-01", To: "2026-6-30", Value: 1500},
		},
	}
	got, ok := resolveParameterValue(p, "2026-06-30")
	if !ok || got != 1500 {
		t.Fatalf("unpadded inclusive sunset should still apply on 30 June, got %v ok=%v", got, ok)
	}
	got, ok = resolveParameterValue(p, "2026-07-01")
	if !ok || got != 1000 {
		t.Fatalf("unpadded sunset must end after 30 June, got %v ok=%v", got, ok)
	}
}
