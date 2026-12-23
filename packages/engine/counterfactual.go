package engine

import (
	"encoding/json"
	"math"
	"sort"
	"strconv"
)

const (
	maxHintCandidatesPerInput = 16
	maxCoupledHintPairs       = 21
	maxHintEvaluations        = 400
)

type hintCandidate struct {
	change string
	val    any
}

type rankedHint struct {
	hint     Hint
	distance hintDistanceValue
}

// hintDistanceValue ranks restoring candidates. An overflowed subtraction
// is farther than any distance Decimal can represent, so it cannot outrank
// a valid nearer threshold.
type hintDistanceValue struct {
	overflow bool
	value    Decimal
}

// computeHints runs deterministic counterfactual search over mutable inputs.
// Single-input candidates are ranked by distance from the current value.
// When no single change restores eligibility, a bounded two-input search
// looks for coupled threshold changes.
func computeHints(compiled *CompiledRulepack, in Inputs, asOf string) []Hint {
	rp := compiled.rp
	thresholds := collectNumericThresholds(rp, asOf)
	evals := 0

	mutable := make([]InputSpec, 0, len(rp.Inputs))
	for _, spec := range rp.Inputs {
		if spec.Mutable {
			mutable = append(mutable, spec)
		}
	}
	sort.Slice(mutable, func(i, j int) bool { return mutable[i].ID < mutable[j].ID })

	candidatesByField := make(map[string][]hintCandidate, len(mutable))
	for _, spec := range mutable {
		candidatesByField[spec.ID] = buildHintCandidates(spec, in, thresholds)
	}

	var singles []rankedHint
	singleFields := map[string]struct{}{}
	for _, spec := range mutable {
		best, ok := bestEligibleHint(compiled, in, asOf, spec, candidatesByField[spec.ID], &evals)
		if !ok {
			continue
		}
		singles = append(singles, best)
		singleFields[spec.ID] = struct{}{}
	}

	hints := make([]Hint, 0, len(singles)+1)
	for _, item := range singles {
		hints = append(hints, item.hint)
	}

	if len(singleFields) == 0 {
		if coupled, ok := bestCoupledHint(compiled, in, asOf, mutable, candidatesByField, &evals); ok {
			hints = append(hints, coupled)
		}
	}

	sort.Slice(hints, func(i, j int) bool {
		if hints[i].Field != hints[j].Field {
			return hints[i].Field < hints[j].Field
		}
		return hints[i].Field2 < hints[j].Field2
	})
	return hints
}

func collectNumericThresholds(rp *Rulepack, asOf string) []Decimal {
	out := make([]Decimal, 0, len(rp.Parameters))
	seen := map[string]struct{}{}
	for _, p := range rp.Parameters {
		v, ok := resolveParameterValue(p, asOf)
		if !ok {
			continue
		}
		d, ok := numericAsDecimal(v)
		if !ok {
			continue
		}
		key := d.Normalize().String()
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, d)
	}
	sort.Slice(out, func(i, j int) bool {
		return CompareDecimal(out[i], out[j]) < 0
	})
	return out
}

func buildHintCandidates(spec InputSpec, in Inputs, thresholds []Decimal) []hintCandidate {
	var candidates []hintCandidate
	switch spec.Type {
	case "bool":
		cur, ok := in[spec.ID].(bool)
		if ok {
			candidates = append(candidates, hintCandidate{"set_to", !cur})
		} else {
			candidates = append(candidates, hintCandidate{"set_to", true}, hintCandidate{"set_to", false})
		}
	case "enum":
		for _, ev := range spec.Values {
			candidates = append(candidates, hintCandidate{"set_to", ev})
		}
	case "int", "money", "decimal":
		for _, threshold := range thresholds {
			atMost, atLeast, hasAtLeast, ok := thresholdCandidates(spec.Type, threshold)
			if !ok {
				continue
			}
			candidates = append(candidates, hintCandidate{"at_most", atMost})
			if hasAtLeast {
				candidates = append(candidates, hintCandidate{"at_least", atLeast})
			}
		}
	}
	sort.SliceStable(candidates, func(i, j int) bool {
		di := hintDistance(spec, in[spec.ID], candidates[i].val)
		dj := hintDistance(spec, in[spec.ID], candidates[j].val)
		if cmp := compareHintDistance(di, dj); cmp != 0 {
			return cmp < 0
		}
		if candidates[i].change != candidates[j].change {
			return candidates[i].change < candidates[j].change
		}
		return hintValueKey(candidates[i].val) < hintValueKey(candidates[j].val)
	})
	if len(candidates) > maxHintCandidatesPerInput {
		candidates = candidates[:maxHintCandidatesPerInput]
	}
	return candidates
}

func thresholdCandidates(inputType string, threshold Decimal) (atMost any, atLeast any, hasAtLeast bool, ok bool) {
	threshold = threshold.Normalize()
	if inputType == "decimal" {
		atMost = decimalHintValue(threshold)
	} else {
		n, nOK := integralHintValue(threshold)
		if !nOK {
			return nil, nil, false, false
		}
		atMost = n
	}
	next, err := nextAbove(threshold)
	if err != nil {
		// Keep the threshold itself when the successor would overflow.
		return atMost, nil, false, true
	}
	if inputType == "decimal" {
		return atMost, decimalHintValue(next), true, true
	}
	n, nOK := integralHintValue(next)
	if !nOK {
		return atMost, nil, false, true
	}
	return atMost, n, true, true
}

func decimalHintValue(d Decimal) any {
	d = d.Normalize()
	if d.Scale == 0 {
		return d.Scaled
	}
	return d
}

func integralHintValue(d Decimal) (int64, bool) {
	n, ok := toInt64(d.Normalize())
	return n, ok
}

func nextAbove(d Decimal) (Decimal, error) {
	d = d.Normalize()
	if d.Scale == 0 {
		if d.Scaled == math.MaxInt64 {
			return Decimal{}, errHintOverflow
		}
		return decimalFromInt(d.Scaled + 1), nil
	}
	if d.Scaled == math.MaxInt64 {
		return Decimal{}, errHintOverflow
	}
	return Decimal{Scaled: d.Scaled + 1, Scale: d.Scale}.Normalize(), nil
}

var errHintOverflow = errHint("hint candidate overflow")

type errHint string

func (e errHint) Error() string { return string(e) }

func bestEligibleHint(compiled *CompiledRulepack, in Inputs, asOf string, spec InputSpec, candidates []hintCandidate, evals *int) (rankedHint, bool) {
	var best rankedHint
	found := false
	for _, cand := range candidates {
		if currentEquals(in[spec.ID], cand.val) {
			continue
		}
		if *evals >= maxHintEvaluations {
			break
		}
		cloned := cloneInputs(in)
		cloned[spec.ID] = cand.val
		*evals++
		dec, err := compiled.Evaluate(cloned, asOf, Options{IncludeHints: false})
		if err != nil || dec.Outcome != OutcomeEligible {
			continue
		}
		distance := hintDistance(spec, in[spec.ID], cand.val)
		item := rankedHint{
			hint: Hint{
				Field:      spec.ID,
				Change:     cand.change,
				Value:      cand.val,
				MessageKey: "hint." + spec.ID,
			},
			distance: distance,
		}
		if !found || hintCloser(item, best) {
			best = item
			found = true
		}
	}
	return best, found
}

func bestCoupledHint(compiled *CompiledRulepack, in Inputs, asOf string, mutable []InputSpec, candidatesByField map[string][]hintCandidate, evals *int) (Hint, bool) {
	var best Hint
	var bestDistance hintDistanceValue
	found := false
	pairs := 0
	for i := 0; i < len(mutable); i++ {
		for j := i + 1; j < len(mutable); j++ {
			if pairs >= maxCoupledHintPairs {
				return best, found
			}
			pairs++
			left, right := mutable[i], mutable[j]
			for _, a := range candidatesByField[left.ID] {
				for _, b := range candidatesByField[right.ID] {
					if currentEquals(in[left.ID], a.val) && currentEquals(in[right.ID], b.val) {
						continue
					}
					if *evals >= maxHintEvaluations {
						return best, found
					}
					cloned := cloneInputs(in)
					cloned[left.ID] = a.val
					cloned[right.ID] = b.val
					*evals++
					dec, err := compiled.Evaluate(cloned, asOf, Options{IncludeHints: false})
					if err != nil || dec.Outcome != OutcomeEligible {
						continue
					}
					distance := addHintDistance(
						hintDistance(left, in[left.ID], a.val),
						hintDistance(right, in[right.ID], b.val),
					)
					hint := Hint{
						Field:      left.ID,
						Change:     a.change,
						Value:      a.val,
						MessageKey: "hint." + left.ID + "+" + right.ID,
						Field2:     right.ID,
						Change2:    b.change,
						Value2:     b.val,
					}
					if !found || compareHintDistance(distance, bestDistance) < 0 ||
						(compareHintDistance(distance, bestDistance) == 0 && coupledHintLess(hint, best)) {
						best = hint
						bestDistance = distance
						found = true
					}
				}
			}
		}
	}
	return best, found
}

func hintCloser(a, b rankedHint) bool {
	cmp := compareHintDistance(a.distance, b.distance)
	if cmp != 0 {
		return cmp < 0
	}
	if a.hint.Change != b.hint.Change {
		return a.hint.Change < b.hint.Change
	}
	return hintValueKey(a.hint.Value) < hintValueKey(b.hint.Value)
}

func coupledHintLess(a, b Hint) bool {
	if a.Field != b.Field {
		return a.Field < b.Field
	}
	if a.Field2 != b.Field2 {
		return a.Field2 < b.Field2
	}
	if a.Change != b.Change {
		return a.Change < b.Change
	}
	if hintValueKey(a.Value) != hintValueKey(b.Value) {
		return hintValueKey(a.Value) < hintValueKey(b.Value)
	}
	if a.Change2 != b.Change2 {
		return a.Change2 < b.Change2
	}
	return hintValueKey(a.Value2) < hintValueKey(b.Value2)
}

func hintDistance(spec InputSpec, current, candidate any) hintDistanceValue {
	switch spec.Type {
	case "bool":
		if currentEquals(current, candidate) {
			return hintDistanceValue{value: decimalFromInt(0)}
		}
		return hintDistanceValue{value: decimalFromInt(1)}
	case "enum":
		if currentEquals(current, candidate) {
			return hintDistanceValue{value: decimalFromInt(0)}
		}
		return hintDistanceValue{value: decimalFromInt(1)}
	default:
		cur, cok := numericAsDecimal(current)
		next, nok := numericAsDecimal(candidate)
		if !cok || !nok {
			return hintDistanceValue{overflow: true}
		}
		diff, err := SubDecimal(next, cur)
		if err != nil {
			return hintDistanceValue{overflow: true}
		}
		if diff.Scaled < 0 {
			neg, nerr := diff.Neg()
			if nerr != nil {
				return hintDistanceValue{overflow: true}
			}
			return hintDistanceValue{value: neg}
		}
		return hintDistanceValue{value: diff}
	}
}

func addHintDistance(a, b hintDistanceValue) hintDistanceValue {
	if a.overflow || b.overflow {
		return hintDistanceValue{overflow: true}
	}
	sum, err := AddDecimal(a.value, b.value)
	if err != nil {
		return hintDistanceValue{overflow: true}
	}
	return hintDistanceValue{value: sum}
}

func compareHintDistance(a, b hintDistanceValue) int {
	if a.overflow != b.overflow {
		if a.overflow {
			return 1
		}
		return -1
	}
	if a.overflow {
		return 0
	}
	return CompareDecimal(a.value, b.value)
}

func cloneInputs(in Inputs) Inputs {
	cloned := make(Inputs, len(in)+2)
	for k, v := range in {
		cloned[k] = v
	}
	return cloned
}

func currentEquals(current, candidate any) bool {
	if current == nil {
		return false
	}
	if cmp, ok := compareValues(current, candidate); ok {
		return cmp == 0
	}
	if cd, cok := numericAsDecimal(current); cok {
		if nd, nok := numericAsDecimal(candidate); nok {
			return CompareDecimal(cd, nd) == 0
		}
	}
	return false
}

func numericAsDecimal(v any) (Decimal, bool) {
	if d, ok := toDecimal(v); ok {
		return d, true
	}
	if n, ok := toInt64(v); ok {
		return decimalFromInt(n), true
	}
	switch n := v.(type) {
	case json.Number:
		if d, err := ParseDecimal(n.String()); err == nil {
			return d, true
		}
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) {
			return Decimal{}, false
		}
		if n == math.Trunc(n) {
			if i, ok := toInt64(n); ok {
				return decimalFromInt(i), true
			}
		}
		if d, err := ParseDecimal(strconv.FormatFloat(n, 'f', -1, 64)); err == nil {
			return d, true
		}
	case string:
		if d, err := ParseDecimal(n); err == nil {
			return d, true
		}
	}
	return Decimal{}, false
}

func hintValueKey(v any) string {
	if d, ok := numericAsDecimal(v); ok {
		return d.Normalize().String()
	}
	switch t := v.(type) {
	case string:
		return t
	case bool:
		if t {
			return "true"
		}
		return "false"
	default:
		return ""
	}
}
