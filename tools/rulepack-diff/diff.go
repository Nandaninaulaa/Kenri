package main

import (
	"fmt"
	"reflect"
	"sort"

	"github.com/SynthReaper/Kenri/packages/engine"
	"github.com/SynthReaper/Kenri/packages/engine/rpfile"
)

// Report is the outcome of diffing two rulepack documents: human-readable
// lines plus the counters the CLI summary prints.
type Report struct {
	Lines        []string
	Gained       int
	Lost         int
	Changed      int
	AddedTests   int
	RemovedTests int
	RenamedTests int
}

// diffDocuments compares structure (effective window, inputs, parameters,
// derived values, criteria) and test coverage/outcomes between two versions
// of a rulepack. Evaluation errors are returned, never swallowed: a test
// that cannot be evaluated on either side is a broken diff, not "unchanged".
func diffDocuments(oldDoc, newDoc *rpfile.Document) (Report, error) {
	var r Report
	r.Lines = append(r.Lines, structuralLines(oldDoc, newDoc)...)

	oldTests := testsByName(oldDoc.Tests)
	newTests := testsByName(newDoc.Tests)

	// Renames: a removed and an added test with identical given/as_of/expect
	// is almost certainly the same case under a new name. Report it as a
	// rename instead of a removal plus an addition so reviewers do not
	// think coverage was dropped.
	renamedFrom := map[string]string{} // new name -> old name
	usedOld := map[string]bool{}
	for _, name := range sortedKeys(newTests) {
		if _, ok := oldTests[name]; ok {
			continue
		}
		for _, oldName := range sortedKeys(oldTests) {
			if _, ok := newTests[oldName]; ok || usedOld[oldName] {
				continue
			}
			if sameTestBody(oldTests[oldName], newTests[name]) {
				renamedFrom[name] = oldName
				usedOld[oldName] = true
				break
			}
		}
	}

	// Union of test names, in deterministic order. Removed tests are still
	// evaluated on both rulepacks (using their old given) so an outcome
	// flip hiding behind a deletion is visible.
	names := map[string]bool{}
	for n := range oldTests {
		names[n] = true
	}
	for n := range newTests {
		names[n] = true
	}
	for _, name := range sortedKeys(names) {
		oldTC, inOld := oldTests[name]
		newTC, inNew := newTests[name]
		switch {
		case inOld && !inNew && usedOld[name]:
			continue // reported under its new name below
		case inOld && !inNew:
			r.RemovedTests++
			r.Lines = append(r.Lines, fmt.Sprintf("REMOVED TEST [%s]", name))
		case !inOld && inNew && renamedFrom[name] != "":
			r.RenamedTests++
			r.Lines = append(r.Lines, fmt.Sprintf("RENAMED TEST [%s] -> [%s]", renamedFrom[name], name))
		case !inOld && inNew:
			r.AddedTests++
			r.Lines = append(r.Lines, fmt.Sprintf("ADDED TEST [%s]", name))
		}

		tc := newTC
		if !inNew {
			tc = oldTC
		}
		dOld, err := engine.Evaluate(&oldDoc.Rulepack, tc.Given, tc.AsOf, engine.Options{})
		if err != nil {
			return r, fmt.Errorf("evaluate old rulepack for test %q: %w", name, err)
		}
		dNew, err := engine.Evaluate(&newDoc.Rulepack, tc.Given, tc.AsOf, engine.Options{})
		if err != nil {
			return r, fmt.Errorf("evaluate new rulepack for test %q: %w", name, err)
		}
		if dOld.Outcome != dNew.Outcome {
			r.Changed++
			r.Lines = append(r.Lines, fmt.Sprintf("CHANGED [%s]: %s -> %s", name, dOld.Outcome, dNew.Outcome))
			if dNew.Outcome == engine.OutcomeEligible {
				r.Gained++
			} else if dOld.Outcome == engine.OutcomeEligible {
				r.Lost++
			}
		}
	}
	return r, nil
}

func testsByName(tests []rpfile.TestCase) map[string]rpfile.TestCase {
	out := make(map[string]rpfile.TestCase, len(tests))
	for _, tc := range tests {
		out[tc.Name] = tc
	}
	return out
}

func sameTestBody(a, b rpfile.TestCase) bool {
	return a.AsOf == b.AsOf && a.Expect == b.Expect && reflect.DeepEqual(a.Given, b.Given)
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// structuralLines reports added/removed/changed declarations. Values are
// rendered with %v so a reviewer sees exactly which field moved.
func structuralLines(oldDoc, newDoc *rpfile.Document) []string {
	var lines []string
	o, n := oldDoc.Rulepack, newDoc.Rulepack
	if o.Effective.From != n.Effective.From || !reflect.DeepEqual(o.Effective.To, n.Effective.To) {
		lines = append(lines, fmt.Sprintf("EFFECTIVE: %s..%s -> %s..%s",
			o.Effective.From, deref(o.Effective.To), n.Effective.From, deref(n.Effective.To)))
	}
	if o.Version != n.Version {
		lines = append(lines, fmt.Sprintf("VERSION: %s -> %s", o.Version, n.Version))
	}
	if o.Status != n.Status {
		lines = append(lines, fmt.Sprintf("STATUS: %s -> %s", o.Status, n.Status))
	}

	lines = append(lines, diffByID("INPUT", o.Inputs, n.Inputs,
		func(v engine.InputSpec) string { return v.ID },
		func(v engine.InputSpec) string {
			return fmt.Sprintf("type=%s currency=%s values=%v mutable=%v", v.Type, v.Currency, v.Values, v.Mutable)
		})...)
	lines = append(lines, diffByID("PARAMETER", o.Parameters, n.Parameters,
		func(v engine.ParameterSpec) string { return v.ID },
		func(v engine.ParameterSpec) string {
			return fmt.Sprintf("type=%s currency=%s values=%v source=%s clause=%s", v.Type, v.Currency, v.Values, v.Source, v.Clause)
		})...)
	lines = append(lines, diffByID("DERIVED", o.Derived, n.Derived,
		func(v engine.DerivedSpec) string { return v.ID },
		func(v engine.DerivedSpec) string { return fmt.Sprintf("expr=%q", v.Expr) })...)
	lines = append(lines, diffByID("CRITERION", o.Criteria, n.Criteria,
		func(v engine.Criterion) string { return v.ID },
		func(v engine.Criterion) string {
			return fmt.Sprintf("kind=%s when=%q source=%s clause=%s", v.Kind, v.When, v.Source, v.Clause)
		})...)
	return lines
}

func deref(s *string) string {
	if s == nil {
		return "open"
	}
	return *s
}

func diffByID[T any](label string, oldItems, newItems []T, id func(T) string, describe func(T) string) []string {
	oldByID := map[string]T{}
	for _, v := range oldItems {
		oldByID[id(v)] = v
	}
	newByID := map[string]T{}
	for _, v := range newItems {
		newByID[id(v)] = v
	}
	var lines []string
	for _, k := range sortedKeys(oldByID) {
		nv, ok := newByID[k]
		if !ok {
			lines = append(lines, fmt.Sprintf("REMOVED %s %s (%s)", label, k, describe(oldByID[k])))
		} else if describe(oldByID[k]) != describe(nv) {
			lines = append(lines, fmt.Sprintf("CHANGED %s %s: %s -> %s", label, k, describe(oldByID[k]), describe(nv)))
		}
	}
	for _, k := range sortedKeys(newByID) {
		if _, ok := oldByID[k]; !ok {
			lines = append(lines, fmt.Sprintf("ADDED %s %s (%s)", label, k, describe(newByID[k])))
		}
	}
	return lines
}
