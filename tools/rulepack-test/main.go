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
	totalRulepacks := 0
	totalTests := 0
	var totalStats mutationStats
	for _, f := range files {
		doc, err := rpfile.Load(f)
		if err != nil {
			fmt.Fprintf(os.Stderr, "FAIL %s: %v\n", f, err)
			failed = true
			continue
		}
		totalRulepacks++
		totalTests += len(doc.Tests)
		for _, tc := range doc.Tests {
			for _, problem := range checkTestCase(doc, tc) {
				fmt.Fprintf(os.Stderr, "FAIL %s [%s]: %s\n", f, tc.Name, problem)
				failed = true
			}
		}
		if *mutate {
			stats := survivingMutantsWithStats(doc)
			totalStats.total += stats.total
			totalStats.killed += stats.killed
			totalStats.survived = append(totalStats.survived, stats.survived...)
			for _, survived := range stats.survived {
				fmt.Fprintf(os.Stderr, "SURVIVED MUTANT %s %s\n", f, survived)
				failed = true
			}
		}
		fmt.Printf("PASS %s (%d tests, mutate=%v)\n", f, len(doc.Tests), *mutate)
	}
	fmt.Printf("SUMMARY: %d rulepacks, %d tests\n", totalRulepacks, totalTests)
	if *mutate {
		fmt.Printf("MUTATION SUMMARY: %d mutants (%d killed, %d survived)\n",
			totalStats.total, totalStats.killed, len(totalStats.survived))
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

type mutationStats struct {
	total    int
	killed   int
	survived []string
}

type opMutant struct {
	from string
	to   string
	expr string
}

// survivingMutants perturbs every parameter value, comparison operator, and
// effective-date boundary in turn and reports mutants no test distinguishes.
func survivingMutants(doc *rpfile.Document) []string {
	return survivingMutantsWithStats(doc).survived
}

func survivingMutantsWithStats(doc *rpfile.Document) mutationStats {
	var stats mutationStats
	if doc == nil {
		return stats
	}

	evalMutant := func(label string, mutate func(), restore func()) {
		stats.total++
		mutate()
		defer restore()
		killed := false
		for _, tc := range doc.Tests {
			if len(checkTestCase(doc, tc)) > 0 {
				killed = true
				break
			}
		}
		if killed {
			stats.killed++
		} else {
			stats.survived = append(stats.survived, label)
		}
	}

	// 1. Parameter value boundary mutations.
	for pi := range doc.Rulepack.Parameters {
		param := &doc.Rulepack.Parameters[pi]
		for vi := range param.Values {
			orig := param.Values[vi].Value
			for _, mutant := range mutateValue(orig, param.Type) {
				m := mutant
				label := fmt.Sprintf("param=%s (%v -> %v)", param.ID, orig, m)
				evalMutant(label, func() { param.Values[vi].Value = m }, func() { param.Values[vi].Value = orig })
			}
		}
	}

	// 2. Comparison operator mutations on criteria and derived expressions.
	for ci := range doc.Rulepack.Criteria {
		crit := &doc.Rulepack.Criteria[ci]
		if crit.When == "" {
			continue
		}
		orig := crit.When
		for _, om := range operatorMutants(orig) {
			next := om.expr
			label := fmt.Sprintf("criterion=%s (%s -> %s)", crit.ID, om.from, om.to)
			evalMutant(label, func() { crit.When = next }, func() { crit.When = orig })
		}
	}
	for di := range doc.Rulepack.Derived {
		drv := &doc.Rulepack.Derived[di]
		if drv.Expr == "" {
			continue
		}
		orig := drv.Expr
		for _, om := range operatorMutants(orig) {
			next := om.expr
			label := fmt.Sprintf("derived=%s (%s -> %s)", drv.ID, om.from, om.to)
			evalMutant(label, func() { drv.Expr = next }, func() { drv.Expr = orig })
		}
	}

	// 3. Effective-date boundary mutations (-1 day, +1 day).
	if doc.Rulepack.Effective.From != "" {
		orig := doc.Rulepack.Effective.From
		for _, next := range shiftISODate(orig) {
			n := next
			label := fmt.Sprintf("effective.from (%s -> %s)", orig, n)
			evalMutant(label, func() { doc.Rulepack.Effective.From = n }, func() { doc.Rulepack.Effective.From = orig })
		}
	}
	if doc.Rulepack.Effective.To != nil && *doc.Rulepack.Effective.To != "" {
		orig := *doc.Rulepack.Effective.To
		for _, next := range shiftISODate(orig) {
			n := next
			label := fmt.Sprintf("effective.to (%s -> %s)", orig, n)
			evalMutant(label, func() { *doc.Rulepack.Effective.To = n }, func() { *doc.Rulepack.Effective.To = orig })
		}
	}

	return stats
}

// shiftISODate returns -1 day and +1 day neighbours for a valid YYYY-MM-DD date.
func shiftISODate(raw string) []string {
	d, err := time.Parse(time.DateOnly, strings.TrimSpace(raw))
	if err != nil {
		return nil
	}
	return []string{
		d.AddDate(0, 0, -1).Format(time.DateOnly),
		d.AddDate(0, 0, 1).Format(time.DateOnly),
	}
}

// operatorMutants flips one comparison operator at a time (< <-> <=, > <-> >=,
// == <-> !=) while ignoring string literals.
func operatorMutants(expr string) []opMutant {
	var out []opMutant
	var quote byte
	for i := 0; i < len(expr); i++ {
		ch := expr[i]
		if quote != 0 {
			if ch == quote {
				quote = 0
			}
			continue
		}
		if ch == '"' || ch == '\'' {
			quote = ch
			continue
		}
		if i+1 < len(expr) {
			two := expr[i : i+2]
			var repl string
			switch two {
			case "<=":
				repl = "<"
			case ">=":
				repl = ">"
			case "==":
				repl = "!="
			case "!=":
				repl = "=="
			}
			if repl != "" {
				out = append(out, opMutant{
					from: two,
					to:   repl,
					expr: expr[:i] + repl + expr[i+2:],
				})
				i++
				continue
			}
		}
		if ch == '<' {
			out = append(out, opMutant{from: "<", to: "<=", expr: expr[:i] + "<=" + expr[i+1:]})
		} else if ch == '>' {
			out = append(out, opMutant{from: ">", to: ">=", expr: expr[:i] + ">=" + expr[i+1:]})
		}
	}
	return out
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
