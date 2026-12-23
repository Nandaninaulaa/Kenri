package main

import (
	"strings"
	"testing"

	"github.com/SynthReaper/Kenri/packages/engine"
	"github.com/SynthReaper/Kenri/packages/engine/rpfile"
)

func doc(capValue int64, tests []rpfile.TestCase) *rpfile.Document {
	return &rpfile.Document{
		Rulepack: engine.Rulepack{
			SchemaVersion: 1, ID: "in.example.x", Version: "0.1.0", Status: "draft",
			Jurisdiction: "IN", Authority: "Example",
			Effective: engine.EffectiveInterval{From: "2026-04-01"},
			Inputs: []engine.InputSpec{
				{ID: "income", Type: "money", Currency: "INR", Mutable: true},
				{ID: "enrolled", Type: "bool", Mutable: true},
			},
			Parameters: []engine.ParameterSpec{
				{ID: "income_cap", Type: "money", Currency: "INR", Source: "notif", Clause: "4(b)",
					Values: []engine.ParameterValue{{From: "2026-04-01", Value: capValue}}},
			},
			Criteria: []engine.Criterion{
				{ID: "income-cap", Kind: "exclude", When: "income > income_cap", Source: "notif", Clause: "4(b)"},
				{ID: "enrolled", Kind: "require", When: "enrolled", Source: "notif", Clause: "3(c)"},
			},
		},
		Tests: tests,
	}
}

func tc(name string, income int64, expect string) rpfile.TestCase {
	return rpfile.TestCase{Name: name, AsOf: "2026-06-01", Expect: expect,
		Given: engine.Inputs{"income": income, "enrolled": true}}
}

func TestDiffReportsRemovedRenamedAndStructural(t *testing.T) {
	oldDoc := doc(100, []rpfile.TestCase{
		tc("at cap", 100, "eligible"),
		tc("dropped case", 50, "eligible"),
		tc("old name", 10, "eligible"),
	})
	newDoc := doc(200, []rpfile.TestCase{
		tc("at cap", 100, "eligible"),
		tc("new name", 10, "eligible"),
		tc("brand new", 150, "eligible"),
	})
	newDoc.Rulepack.Version = "0.2.0"
	newDoc.Rulepack.Effective.From = "2026-05-01"
	newDoc.Rulepack.Inputs = append(newDoc.Rulepack.Inputs, engine.InputSpec{ID: "category", Type: "enum"})
	newDoc.Rulepack.Criteria[0].When = "income >= income_cap"

	report, err := diffDocuments(oldDoc, newDoc)
	if err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(report.Lines, "\n")
	for _, want := range []string{
		"REMOVED TEST [dropped case]",
		"RENAMED TEST [old name] -> [new name]",
		"ADDED TEST [brand new]",
		"CHANGED PARAMETER income_cap",
		"ADDED INPUT category",
		"CHANGED CRITERION income-cap",
		"EFFECTIVE: 2026-04-01..open -> 2026-05-01..open",
		"VERSION: 0.1.0 -> 0.2.0",
		// 150 was over the old cap, under the new one.
		"CHANGED [brand new]: ineligible -> eligible",
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("missing %q in:\n%s", want, joined)
		}
	}
	if report.RemovedTests != 1 || report.RenamedTests != 1 || report.AddedTests != 1 {
		t.Errorf("counts removed=%d renamed=%d added=%d", report.RemovedTests, report.RenamedTests, report.AddedTests)
	}
	if report.Gained != 1 || report.Lost != 0 {
		t.Errorf("gained=%d lost=%d", report.Gained, report.Lost)
	}
}

func TestDiffPropagatesEvaluateErrors(t *testing.T) {
	oldDoc := doc(100, []rpfile.TestCase{tc("bad", 1, "eligible")})
	newDoc := doc(100, []rpfile.TestCase{tc("bad", 1, "eligible")})
	// Wrong input type must surface, not read as "unchanged".
	newDoc.Tests[0].Given["income"] = "not-a-number"
	if _, err := diffDocuments(oldDoc, newDoc); err == nil {
		t.Fatal("expected evaluation error to propagate")
	}
}

func TestDiffIdenticalIsQuiet(t *testing.T) {
	d := doc(100, []rpfile.TestCase{tc("at cap", 100, "eligible")})
	report, err := diffDocuments(d, d)
	if err != nil {
		t.Fatal(err)
	}
	if len(report.Lines) != 0 || report.Changed != 0 {
		t.Fatalf("identical docs produced %v", report.Lines)
	}
}
