// Command rulepack-test runs the embedded tests[] cases of every rulepack
// under a target path. With -mutate it also perturbs each parameter value
// (boundary mutation) and fails if no test notices the change.
package main

import (
	"flag"
	"fmt"
	"math"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/SynthReaper/Kenri/packages/engine"
	"github.com/SynthReaper/Kenri/packages/engine/rpfile"
)

func main() {
	mutate := flag.Bool("mutate", false, "run boundary mutation tests on parameters")
	flag.Parse()
	target := "./rulepacks"
	if flag.NArg() > 0 {
		target = flag.Arg(0)
	}
	files, err := rpfile.FindRulepacks(target)
	if err != nil {
		fmt.Fprintf(os.Stderr, "rulepack-test: %v\n", err)
		os.Exit(1)
	}
	failed := false
	for _, f := range files {
		doc, err := rpfile.Load(f)
		if err != nil {
			fmt.Fprintf(os.Stderr, "FAIL %s: %v\n", f, err)
			failed = true
			continue
		}
		for _, tc := range doc.Tests {
			for _, problem := range checkTestCase(doc, tc) {
				fmt.Fprintf(os.Stderr, "FAIL %s [%s]: %s\n", f, tc.Name, problem)
				failed = true
			}
		}
		if *mutate {
			for _, survived := range survivingMutants(doc) {
				fmt.Fprintf(os.Stderr, "SURVIVED MUTANT %s %s\n", f, survived)
				failed = true
			}
		}
		fmt.Printf("PASS %s (%d tests, mutate=%v)\n", f, len(doc.Tests), *mutate)
	}
	if failed {
		os.Exit(1)
	}
}

// checkTestCase evaluates one embedded case and returns every mismatch:
// outcome always, plus the missing-input set and per-criterion results
// when the case specifies them (expect_missing / expect_criteria).
func checkTestCase(doc *rpfile.Document, tc rpfile.TestCase) []string {
	dec, err := engine.Evaluate(&doc.Rulepack, tc.Given, tc.AsOf, engine.Options{})
	if err != nil {
		return []string{fmt.Sprintf("expected %s, evaluation error: %v", tc.Expect, err)}
	}
	var problems []string
	if string(dec.Outcome) != tc.Expect {
		problems = append(problems, fmt.Sprintf("expected %s, got %s", tc.Expect, dec.Outcome))
	}
	if tc.ExpectMissing != nil && !sameStringSet(tc.ExpectMissing, dec.MissingInputs) {
		problems = append(problems, fmt.Sprintf("expected missing_inputs %v, got %v",
			sortedCopy(tc.ExpectMissing), sortedCopy(dec.MissingInputs)))
	}
	if len(tc.ExpectCriteria) > 0 {
		got := map[string]string{}
		for _, c := range dec.Criteria {
			got[c.ID] = triName(c.Result)
		}
		for _, id := range sortedKeys(tc.ExpectCriteria) {
			want := strings.ToLower(strings.TrimSpace(tc.ExpectCriteria[id]))
			actual, ok := got[id]
			if !ok {
				problems = append(problems, fmt.Sprintf("expected criterion %q=%s, but no such criterion result", id, want))
			} else if actual != want {
				problems = append(problems, fmt.Sprintf("expected criterion %q=%s, got %s", id, want, actual))
			}
		}
	}
	return problems
}

func triName(t engine.Tri) string {
	switch t {
	case engine.TriTrue:
		return "true"
	case engine.TriFalse:
		return "false"
	default:
		return "unknown"
	}
}

func sameStringSet(a, b []string) bool {
	as, bs := sortedCopy(a), sortedCopy(b)
	if len(as) != len(bs) {
		return false
	}
	for i := range as {
		if as[i] != bs[i] {
			return false
		}
	}
	return true
}

func sortedCopy(in []string) []string {
	out := append([]string(nil), in...)
	sort.Strings(out)
	return out
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// survivingMutants perturbs every parameter value in turn and reports the
// mutants no embedded test can distinguish from the original. The document
// is restored after each mutant.
func survivingMutants(doc *rpfile.Document) []string {
	var survived []string
	for pi := range doc.Rulepack.Parameters {
		param := &doc.Rulepack.Parameters[pi]
		for vi := range param.Values {
			orig := param.Values[vi].Value
			for _, mutant := range mutateValue(orig, param.Type) {
				param.Values[vi].Value = mutant
				killed := false
				for _, tc := range doc.Tests {
					if len(checkTestCase(doc, tc)) > 0 {
						killed = true
						break
					}
				}
				if !killed {
					survived = append(survived, fmt.Sprintf("param=%s (%v -> %v)", param.ID, orig, mutant))
				}
			}
			param.Values[vi].Value = orig
		}
	}
	return survived
}

// mutateValue returns boundary neighbours for a parameter value. Money and
// Decimal move by one minor/scaled unit, dates by one day, bools flip,
// floats by a small and a whole step. Unknown shapes return nil (nothing
// meaningful to mutate) rather than guessing.
func mutateValue(orig any, paramType string) []any {
	switch v := orig.(type) {
	case bool:
		return []any{!v}
	case int64:
		return []any{v - 1, v + 1}
	case int:
		return []any{int64(v) - 1, int64(v) + 1}
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return nil
		}
		return []any{v - 1, v + 1, v - 0.5, v + 0.5}
	case engine.Money:
		return []any{
			engine.Money{Amount: v.Amount - 1, Currency: v.Currency},
			engine.Money{Amount: v.Amount + 1, Currency: v.Currency},
		}
	case engine.Decimal:
		return []any{
			engine.Decimal{Scaled: v.Scaled - 1, Scale: v.Scale}.Normalize(),
			engine.Decimal{Scaled: v.Scaled + 1, Scale: v.Scale}.Normalize(),
		}
	case string:
		if paramType == "date" || paramType == "" {
			if d, err := time.Parse(time.DateOnly, v); err == nil {
				return []any{
					d.AddDate(0, 0, -1).Format(time.DateOnly),
					d.AddDate(0, 0, 1).Format(time.DateOnly),
				}
			}
		}
		if paramType == "decimal" {
			if dec, err := engine.ParseDecimal(strings.TrimSpace(v)); err == nil {
				return mutateValue(dec, paramType)
			}
		}
	}
	return nil
}
