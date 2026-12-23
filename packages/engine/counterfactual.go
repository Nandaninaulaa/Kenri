package engine

import (
	"encoding/json"
	"math"
	"sort"
	"strconv"
	"time"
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
	thresholds := collectNumericThresholds(compiled, asOf)
	dates := collectHintDates(compiled, asOf, thresholds)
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
		fieldThresholds := thresholds
		if spec.Type == "int" || spec.Type == "money" || spec.Type == "decimal" {
			fieldThresholds = collectFieldNumericThresholds(compiled, asOf, spec.ID)
		}
		candidatesByField[spec.ID] = buildHintCandidates(spec, in, fieldThresholds, dates)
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

// walkHintAST visits the compiled tree without reparsing expressions.
func walkHintAST(n *exprNode, visit func(*exprNode) bool) {
	if n == nil || !visit(n) {
		return
	}
	walkHintAST(n.left, visit)
	walkHintAST(n.right, visit)
	for _, arg := range n.args {
		walkHintAST(arg, visit)
	}
}

func walkHintExpressions(compiled *CompiledRulepack, visit func(*exprNode) bool) {
	for _, criterion := range compiled.criteria {
		walkHintAST(criterion.ast, visit)
	}
	for _, ast := range compiled.derived {
		walkHintAST(ast, visit)
	}
}

func signedHintLiteral(n *exprNode) (Decimal, bool) {
	if n == nil {
		return Decimal{}, false
	}
	if n.kind == nodeUnary && n.op == "-" {
		d, ok := signedHintLiteral(n.left)
		if !ok {
			return Decimal{}, false
		}
		neg, err := d.Neg()
		return neg, err == nil
	}
	if n.kind == nodeLit {
		switch n.val.(type) {
		case int64, Decimal:
			return numericAsDecimal(n.val)
		}
	}
	return Decimal{}, false
}

func collectNumericThresholds(compiled *CompiledRulepack, asOf string) []Decimal {
	out := make([]Decimal, 0, len(compiled.rp.Parameters))
	seen := map[string]struct{}{}
	add := func(d Decimal) {
		d = d.Normalize()
		key := d.String()
		if _, dup := seen[key]; !dup {
			seen[key] = struct{}{}
			out = append(out, d)
		}
	}
	for _, p := range compiled.rp.Parameters {
		if v, ok := resolveParameterValue(p, asOf); ok {
			if d, ok := numericAsDecimal(v); ok {
				add(d)
			}
		}
	}
	walkHintExpressions(compiled, func(n *exprNode) bool {
		if d, ok := signedHintLiteral(n); ok {
			add(d)
			return false
		}
		return true
	})
	sort.Slice(out, func(i, j int) bool {
		return CompareDecimal(out[i], out[j]) < 0
	})
	return out
}

// hintDependsOnField follows derived variables so criteria that refer to a
// derived value still contribute thresholds for the mutable input behind it.
func hintDependsOnField(n *exprNode, field string, derived map[string]*exprNode, visiting map[string]bool) bool {
	if n == nil {
		return false
	}
	if n.kind == nodeIdent {
		id, _ := n.val.(string)
		if id == field {
			return true
		}
		if ast, ok := derived[id]; ok && !visiting[id] {
			visiting[id] = true
			found := hintDependsOnField(ast, field, derived, visiting)
			delete(visiting, id)
			if found {
				return true
			}
		}
	}
	if hintDependsOnField(n.left, field, derived, visiting) ||
		hintDependsOnField(n.right, field, derived, visiting) {
		return true
	}
	for _, arg := range n.args {
		if hintDependsOnField(arg, field, derived, visiting) {
			return true
		}
	}
	return false
}

// collectFieldNumericThresholds selects only predicates involving this input.
// A global pool can crowd out a valid boundary before the 16-candidate limit.
func collectFieldNumericThresholds(compiled *CompiledRulepack, asOf, field string) []Decimal {
	seen := make(map[string]Decimal)
	add := func(d Decimal) {
		d = d.Normalize()
		seen[d.String()] = d
	}
	parameters := make(map[string]Decimal)
	for _, p := range compiled.rp.Parameters {
		if value, ok := resolveParameterValue(p, asOf); ok {
			if d, ok := numericAsDecimal(value); ok {
				parameters[p.ID] = d
			}
		}
	}
	var collect func(*exprNode, map[string]bool)
	collect = func(root *exprNode, visiting map[string]bool) {
		walkHintAST(root, func(n *exprNode) bool {
			if d, ok := signedHintLiteral(n); ok {
				add(d)
				return false
			}
			if n.kind == nodeIdent {
				id, _ := n.val.(string)
				if d, ok := parameters[id]; ok {
					add(d)
				}
				if ast, ok := compiled.derived[id]; ok && !visiting[id] {
					visiting[id] = true
					collect(ast, visiting)
					delete(visiting, id)
				}
			}
			return true
		})
	}
	for _, criterion := range compiled.criteria {
		walkHintAST(criterion.ast, func(n *exprNode) bool {
			if n.kind == nodeBinary {
				switch n.op {
				case "==", "!=", "<", "<=", ">", ">=", "in":
					if hintDependsOnField(n, field, compiled.derived, map[string]bool{}) {
						collect(n, map[string]bool{})
						return false
					}
				}
			}
			return true
		})
	}
	out := make([]Decimal, 0, len(seen))
	for _, d := range seen {
		out = append(out, d)
	}
	sort.Slice(out, func(i, j int) bool { return CompareDecimal(out[i], out[j]) < 0 })
	return out
}

// calendarShift clamps a shift to the last day of the target month.
// time.AddDate normalizes February 31 into March, skipping valid boundaries.
func calendarShift(t time.Time, years, months int) time.Time {
	first := time.Date(t.Year()+years, t.Month(), 1, 0, 0, 0, 0, time.UTC)
	first = first.AddDate(0, months, 0)
	lastDay := first.AddDate(0, 1, -1).Day()
	day := t.Day()
	if day > lastDay {
		day = lastDay
	}
	return first.AddDate(0, 0, day-1)
}

// Date candidates use exact calendar boundaries and adjacent days. Numeric
// thresholds also seed year/month offsets from as_of for duration rules.
func collectHintDates(compiled *CompiledRulepack, asOf string, thresholds []Decimal) []string {
	seen := map[string]struct{}{}
	add := func(t time.Time) {
		for _, delta := range []int{-1, 0, 1} {
			s := t.AddDate(0, 0, delta).Format("2006-01-02")
			if _, err := time.Parse("2006-01-02", s); err == nil {
				seen[s] = struct{}{}
			}
		}
	}
	addString := func(v any) {
		if s, ok := v.(string); ok {
			if t, err := time.Parse("2006-01-02", s); err == nil {
				add(t)
			}
		}
	}
	addString(asOf)
	for _, p := range compiled.rp.Parameters {
		if v, ok := resolveParameterValue(p, asOf); ok {
			addString(v)
		}
	}
	walkHintExpressions(compiled, func(n *exprNode) bool {
		if n.kind == nodeLit {
			addString(n.val)
		}
		return true
	})
	if anchor, err := time.Parse("2006-01-02", asOf); err == nil {
		for _, d := range thresholds {
			n, ok := integralHintValue(d)
			if !ok || n < -120000 || n > 120000 {
				continue
			}
			// Include the next complete duration as well as the threshold:
			// a strict >18-years rule needs the 19-year boundary.
			for _, step := range []int64{n - 1, n, n + 1} {
				if step < -120000 || step > 120000 {
					continue
				}
				for _, sign := range []int{-1, 1} {
					offset := sign * int(step)
					add(calendarShift(anchor, 0, offset))
					if offset >= -9999 && offset <= 9999 {
						add(calendarShift(anchor, offset, 0))
					}
				}
			}
		}
	}
	out := make([]string, 0, len(seen))
	for s := range seen {
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}

func buildHintCandidates(spec InputSpec, in Inputs, thresholds []Decimal, dates []string) []hintCandidate {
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
	case "date":
		for _, date := range dates {
			if !currentEquals(in[spec.ID], date) {
				candidates = append(candidates, hintCandidate{"set_to", date})
			}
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
	case "date":
		cur, cok := current.(string)
		next, nok := candidate.(string)
		a, ae := time.Parse("2006-01-02", cur)
		b, be := time.Parse("2006-01-02", next)
		if !cok || !nok || ae != nil || be != nil {
			return hintDistanceValue{overflow: true}
		}
		days := (b.Unix() - a.Unix()) / 86400
		if days < 0 {
			days = -days
		}
		return hintDistanceValue{value: decimalFromInt(days)}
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
