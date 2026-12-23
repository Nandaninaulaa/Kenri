package engine

import (
	"fmt"
	"math"
	"reflect"
	"sort"
	"strconv"
	"strings"
)

const maxFuel = 1000

type k3Val struct {
	known bool
	val   any
	deps  map[string]struct{}
}

func unknownVal(deps ...map[string]struct{}) k3Val {
	merged := make(map[string]struct{})
	for _, d := range deps {
		for k := range d {
			merged[k] = struct{}{}
		}
	}
	return k3Val{known: false, deps: merged}
}

func knownVal(v any, used ...map[string]struct{}) k3Val {
	merged := make(map[string]struct{})
	for _, u := range used {
		for k := range u {
			merged[k] = struct{}{}
		}
	}
	return k3Val{known: true, val: v, deps: merged}
}

type evalCtx struct {
	env     map[string]any
	derived map[string]*exprNode
	// memo caches derived values for this evaluation only (env is fixed
	// for its lifetime); active tracks the derived stack so a cycle that
	// slipped past Compile is an explicit error, not a fuel trip.
	memo   map[string]k3Val
	active map[string]bool
	fuel   int
}

func (c *evalCtx) eval(n *exprNode) (k3Val, error) {
	c.fuel++
	if c.fuel > maxFuel {
		return k3Val{}, fmt.Errorf("evaluation fuel exceeded (%d)", maxFuel)
	}
	switch n.kind {
	case nodeLit:
		return knownVal(n.val), nil
	case nodeIdent:
		name := n.val.(string)
		if v, ok := c.env[name]; ok {
			return knownVal(v, map[string]struct{}{name: {}}), nil
		}
		if dNode, ok := c.derived[name]; ok {
			if v, hit := c.memo[name]; hit {
				return v, nil
			}
			if c.active[name] {
				return k3Val{}, fmt.Errorf("derived cycle detected at %q", name)
			}
			// evalCtx is also built directly in tests without these
			// maps; init lazily instead of panicking on assignment.
			if c.active == nil {
				c.active = make(map[string]bool)
			}
			if c.memo == nil {
				c.memo = make(map[string]k3Val)
			}
			c.active[name] = true
			v, err := c.eval(dNode)
			delete(c.active, name)
			if err != nil {
				return k3Val{}, err
			}
			// Deps must name the derived id's own inputs, not just the
			// id, so missing-input attribution stays on real inputs.
			c.memo[name] = v
			return v, nil
		}
		return unknownVal(map[string]struct{}{name: {}}), nil
	case nodeList:
		out := make([]any, 0, len(n.args))
		used := make(map[string]struct{})
		for _, a := range n.args {
			v, err := c.eval(a)
			if err != nil {
				return k3Val{}, err
			}
			if !v.known {
				return unknownVal(v.deps), nil
			}
			for k := range v.deps {
				used[k] = struct{}{}
			}
			out = append(out, v.val)
		}
		return knownVal(out, used), nil
	case nodeUnary:
		v, err := c.eval(n.left)
		if err != nil {
			return k3Val{}, err
		}
		if !v.known {
			return unknownVal(v.deps), nil
		}
		if n.op == "-" {
			if d, ok := v.val.(Decimal); ok {
				neg, err := d.Neg()
				if err != nil {
					return k3Val{}, err
				}
				return knownVal(neg, v.deps), nil
			}
			if iv, ok := toInt64(v.val); ok {
				if iv == math.MinInt64 {
					return k3Val{}, fmt.Errorf("unary minus overflow")
				}
				return knownVal(-iv, v.deps), nil
			}
			return k3Val{}, fmt.Errorf("unary - expects a number")
		}
		b, ok := v.val.(bool)
		if !ok {
			return k3Val{}, fmt.Errorf("not expects bool")
		}
		return knownVal(!b, v.deps), nil
	case nodeBinary:
		return c.evalBinary(n)
	case nodeCall:
		return c.evalCall(n)
	default:
		return k3Val{}, fmt.Errorf("unknown AST node")
	}
}

func (c *evalCtx) evalBinary(n *exprNode) (k3Val, error) {
	// Kleene K3 short-circuiting for and/or.
	if n.op == "and" || n.op == "or" {
		lv, err := c.eval(n.left)
		if err != nil {
			return k3Val{}, err
		}
		if lv.known {
			lb, ok := lv.val.(bool)
			if !ok {
				return k3Val{}, fmt.Errorf("%s expects bool", n.op)
			}
			if n.op == "and" && !lb {
				return knownVal(false, lv.deps), nil
			}
			if n.op == "or" && lb {
				return knownVal(true, lv.deps), nil
			}
		}
		rv, err := c.eval(n.right)
		if err != nil {
			return k3Val{}, err
		}
		if rv.known {
			rb, ok := rv.val.(bool)
			if !ok {
				return k3Val{}, fmt.Errorf("%s expects bool", n.op)
			}
			if n.op == "and" && !rb {
				return knownVal(false, rv.deps), nil
			}
			if n.op == "or" && rb {
				return knownVal(true, rv.deps), nil
			}
			if lv.known {
				return knownVal(rb, lv.deps, rv.deps), nil
			}
			return lv, nil
		}
		if lv.known {
			return rv, nil
		}
		return unknownVal(lv.deps, rv.deps), nil
	}

	lv, err := c.eval(n.left)
	if err != nil {
		return k3Val{}, err
	}
	rv, err := c.eval(n.right)
	if err != nil {
		return k3Val{}, err
	}
	if !lv.known || !rv.known {
		missing := make(map[string]struct{})
		if !lv.known {
			for k := range lv.deps {
				missing[k] = struct{}{}
			}
		}
		if !rv.known {
			for k := range rv.deps {
				missing[k] = struct{}{}
			}
		}
		return unknownVal(missing), nil
	}

	switch n.op {
	case "+", "-", "*", "/":
		if _, isDec := lv.val.(Decimal); isDec {
			res, err := decimalArith(n.op, lv.val, rv.val)
			if err != nil {
				return k3Val{}, err
			}
			return knownVal(res, lv.deps, rv.deps), nil
		}
		if _, isDec := rv.val.(Decimal); isDec {
			res, err := decimalArith(n.op, lv.val, rv.val)
			if err != nil {
				return k3Val{}, err
			}
			return knownVal(res, lv.deps, rv.deps), nil
		}
		li, lok := toInt64(lv.val)
		ri, rok := toInt64(rv.val)
		if !lok || !rok {
			return k3Val{}, fmt.Errorf("arithmetic %s requires numbers", n.op)
		}
		switch n.op {
		case "+":
			if (ri > 0 && li > math.MaxInt64-ri) || (ri < 0 && li < math.MinInt64-ri) {
				return k3Val{}, fmt.Errorf("integer addition overflow")
			}
			return knownVal(li+ri, lv.deps, rv.deps), nil
		case "-":
			if (ri < 0 && li > math.MaxInt64+ri) || (ri > 0 && li < math.MinInt64+ri) {
				return k3Val{}, fmt.Errorf("integer subtraction overflow")
			}
			return knownVal(li-ri, lv.deps, rv.deps), nil
		case "*":
			if li == 0 || ri == 0 {
				return knownVal(int64(0), lv.deps, rv.deps), nil
			}
			if (li == -1 && ri == math.MinInt64) || (ri == -1 && li == math.MinInt64) {
				return k3Val{}, fmt.Errorf("integer multiplication overflow")
			}
			prod := li * ri
			if prod/li != ri {
				return k3Val{}, fmt.Errorf("integer multiplication overflow")
			}
			return knownVal(prod, lv.deps, rv.deps), nil
		case "/":
			if ri == 0 {
				return k3Val{}, fmt.Errorf("division by zero")
			}
			if li == math.MinInt64 && ri == -1 {
				return k3Val{}, fmt.Errorf("integer division overflow")
			}
			return knownVal(li/ri, lv.deps, rv.deps), nil
		}
	case "==", "!=", "<", "<=", ">", ">=":
		if am, aok := lv.val.(Money); aok {
			bm, bok := rv.val.(Money)
			if !bok {
				return k3Val{}, fmt.Errorf("cannot compare money with non-money using %s", n.op)
			}
			cmp, err := CompareMoney(am, bm)
			if err != nil {
				return k3Val{}, err
			}
			return knownVal(evalComparisonOp(n.op, cmp), lv.deps, rv.deps), nil
		}
		if _, bok := rv.val.(Money); bok {
			return k3Val{}, fmt.Errorf("cannot compare non-money with money using %s", n.op)
		}
		cmp, ok := compareValues(lv.val, rv.val)
		if !ok {
			return k3Val{}, fmt.Errorf("cannot compare values with %s", n.op)
		}
		return knownVal(evalComparisonOp(n.op, cmp), lv.deps, rv.deps), nil
	case "in":
		items, ok := rv.val.([]any)
		if !ok {
			return k3Val{}, fmt.Errorf("right side of 'in' must be a list")
		}
		for _, it := range items {
			if am, aok := lv.val.(Money); aok {
				bm, bok := it.(Money)
				if !bok {
					return k3Val{}, fmt.Errorf("cannot compare money with non-money using in")
				}
				cmp, err := CompareMoney(am, bm)
				if err != nil {
					return k3Val{}, err
				}
				if cmp == 0 {
					return knownVal(true, lv.deps, rv.deps), nil
				}
				continue
			}
			if _, bok := it.(Money); bok {
				return k3Val{}, fmt.Errorf("cannot compare non-money with money using in")
			}
			if cmp, ok := compareValues(lv.val, it); ok && cmp == 0 {
				return knownVal(true, lv.deps, rv.deps), nil
			}
		}
		return knownVal(false, lv.deps, rv.deps), nil
	}
	return k3Val{}, fmt.Errorf("unsupported operator %s", n.op)
}

func (c *evalCtx) evalCall(n *exprNode) (k3Val, error) {
	if n.op == "is_set" {
		if len(n.args) != 1 || n.args[0].kind != nodeIdent {
			return k3Val{}, fmt.Errorf("is_set expects 1 identifier")
		}
		v, err := c.eval(n.args[0])
		if err != nil {
			return k3Val{}, err
		}
		return knownVal(v.known && v.val != nil, v.deps), nil
	}

	vals := make([]k3Val, 0, len(n.args))
	missing := make(map[string]struct{})
	used := make(map[string]struct{})
	for _, a := range n.args {
		v, err := c.eval(a)
		if err != nil {
			return k3Val{}, err
		}
		if !v.known {
			for k := range v.deps {
				missing[k] = struct{}{}
			}
		} else {
			for k := range v.deps {
				used[k] = struct{}{}
			}
		}
		vals = append(vals, v)
	}
	if len(missing) > 0 {
		return unknownVal(missing), nil
	}

	switch n.op {
	case "years_between", "months_between":
		if len(vals) != 2 {
			return k3Val{}, fmt.Errorf("%s expects 2 dates", n.op)
		}
		d1, ok1 := vals[0].val.(string)
		d2, ok2 := vals[1].val.(string)
		if !ok1 || !ok2 {
			return k3Val{}, fmt.Errorf("%s expects YYYY-MM-DD strings", n.op)
		}
		y1, m1, day1, err := parseISODate(d1)
		if err != nil {
			return k3Val{}, err
		}
		y2, m2, day2, err := parseISODate(d2)
		if err != nil {
			return k3Val{}, err
		}
		if n.op == "years_between" {
			years := y2 - y1
			if m2 < m1 || (m2 == m1 && day2 < day1) {
				years--
			}
			return knownVal(int64(years), used), nil
		}
		months := (y2-y1)*12 + (m2 - m1)
		if day2 < day1 {
			months--
		}
		return knownVal(int64(months), used), nil
	case "between":
		if len(vals) != 3 {
			return k3Val{}, fmt.Errorf("between expects 3 arguments")
		}
		c1, ok1 := compareValues(vals[0].val, vals[1].val)
		c2, ok2 := compareValues(vals[0].val, vals[2].val)
		if !ok1 || !ok2 {
			return k3Val{}, fmt.Errorf("between arguments not comparable")
		}
		return knownVal(c1 >= 0 && c2 <= 0, used), nil
	case "min", "max":
		if len(vals) == 0 {
			return k3Val{}, fmt.Errorf("%s expects at least 1 argument", n.op)
		}
		best, ok := toDecimal(vals[0].val)
		if !ok {
			// Convert integral inputs (int, int64, json.Number, or integral float64) to Decimal for exact comparison.
			if iv, iok := toInt64(vals[0].val); iok {
				best, ok = decimalFromInt(iv), true
			}
		}
		if !ok {
			return k3Val{}, fmt.Errorf("%s expects numbers", n.op)
		}
		bestVal := vals[0].val
		for _, v := range vals[1:] {
			cur, cok := toDecimal(v.val)
			if !cok {
				if iv, iok := toInt64(v.val); iok {
					cur, cok = decimalFromInt(iv), true
				}
			}
			if !cok {
				return k3Val{}, fmt.Errorf("%s expects numbers", n.op)
			}
			cmp := CompareDecimal(cur, best)
			if (n.op == "min" && cmp < 0) || (n.op == "max" && cmp > 0) {
				best, bestVal = cur, v.val
			}
		}
		return knownVal(bestVal, used), nil
	case "count":
		if len(vals) != 1 {
			return k3Val{}, fmt.Errorf("count expects 1 list argument")
		}
		rv := reflect.ValueOf(vals[0].val)
		if rv.IsValid() && rv.Kind() == reflect.Slice {
			return knownVal(int64(rv.Len()), used), nil
		}
		if _, ok := toMemberSlice(vals[0].val); !ok {
			return k3Val{}, fmt.Errorf("count expects a list")
		}
		return knownVal(int64(reflect.ValueOf(vals[0].val).Len()), used), nil
	case "sum":
		if len(vals) != 2 {
			return k3Val{}, fmt.Errorf("sum expects (list, field)")
		}
		items, ok := toMemberSlice(vals[0].val)
		field, fok := vals[1].val.(string)
		if !ok || !fok {
			return k3Val{}, fmt.Errorf("sum expects (list, string)")
		}
		var total int64
		var decTotal Decimal
		useDecimal := false
		missingFields := map[string]struct{}{}
		for _, m := range items {
			raw, exists := m[field]
			if !exists {
				c.addMissingField(missingFields, field, used)
				continue
			}
			if d, dok := raw.(Decimal); dok {
				if !useDecimal {
					decTotal = decimalFromInt(total)
					useDecimal = true
				}
				var err error
				decTotal, err = AddDecimal(decTotal, d.Normalize())
				if err != nil {
					return k3Val{}, err
				}
				continue
			}
			v, ok := toInt64(raw)
			if !ok {
				return k3Val{}, fmt.Errorf("sum field %q must be numeric", field)
			}
			if useDecimal {
				var err error
				decTotal, err = AddDecimal(decTotal, decimalFromInt(v))
				if err != nil {
					return k3Val{}, err
				}
				continue
			}
			if (v > 0 && total > math.MaxInt64-v) || (v < 0 && total < math.MinInt64-v) {
				return k3Val{}, fmt.Errorf("integer addition overflow")
			}
			total += v
		}
		if len(missingFields) > 0 {
			return unknownVal(missingFields), nil
		}
		if useDecimal {
			norm := decTotal.Normalize()
			if norm.Scale == 0 {
				return knownVal(norm.Scaled, used), nil
			}
			return knownVal(norm, used), nil
		}
		return knownVal(total, used), nil

	case "any", "all":
		if len(vals) != 2 {
			return k3Val{}, fmt.Errorf("%s expects (list, field)", n.op)
		}
		items, ok := toMemberSlice(vals[0].val)
		field, fok := vals[1].val.(string)
		if !ok || !fok {
			return k3Val{}, fmt.Errorf("%s expects (list, string)", n.op)
		}
		missingFields := map[string]struct{}{}
		for _, m := range items {
			raw, exists := m[field]
			if !exists {
				c.addMissingField(missingFields, field, used)
				continue
			}
			b, ok := raw.(bool)
			if !ok {
				return k3Val{}, fmt.Errorf("%s field %q must be bool", n.op, field)
			}
			if n.op == "any" && b {
				return knownVal(true, used), nil
			}
			if n.op == "all" && !b {
				return knownVal(false, used), nil
			}
		}
		if len(missingFields) > 0 {
			return unknownVal(missingFields), nil
		}
		return knownVal(n.op == "all", used), nil
	default:
		return k3Val{}, fmt.Errorf("unknown function %q", n.op)
	}
}

func (c *evalCtx) addMissingField(missing map[string]struct{}, field string, used map[string]struct{}) {
	if _, isDerived := c.derived[field]; isDerived || field == "as_of" {
		for k := range used {
			missing[k] = struct{}{}
		}
		return
	}
	missing[field] = struct{}{}
}

func toMemberSlice(v any) ([]map[string]any, bool) {
	switch s := v.(type) {
	case []map[string]any:
		return s, true
	case []any:
		out := make([]map[string]any, 0, len(s))
		for _, item := range s {
			m, ok := item.(map[string]any)
			if !ok {
				return nil, false
			}
			out = append(out, m)
		}
		return out, true
	default:
		return nil, false
	}
}

func parseISODate(s string) (int, int, int, error) {
	parts := strings.Split(s, "-")
	if len(parts) != 3 {
		return 0, 0, 0, fmt.Errorf("invalid ISO date %q", s)
	}
	y, err1 := strconv.Atoi(parts[0])
	m, err2 := strconv.Atoi(parts[1])
	d, err3 := strconv.Atoi(parts[2])
	if err1 != nil || err2 != nil || err3 != nil || m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m) {
		return 0, 0, 0, fmt.Errorf("invalid ISO date %q", s)
	}
	return y, m, d, nil
}

// daysInMonth returns the number of days in month m of year y using the
// Gregorian leap-year rules. The caller passes a month in the range 1-12.
func daysInMonth(y, m int) int {
	switch m {
	case 4, 6, 9, 11:
		return 30
	case 2:
		if y%400 == 0 || (y%4 == 0 && y%100 != 0) {
			return 29
		}
		return 28
	default:
		return 31
	}
}

func evalComparisonOp(op string, cmp int) bool {
	switch op {
	case "==":
		return cmp == 0
	case "!=":
		return cmp != 0
	case "<":
		return cmp < 0
	case "<=":
		return cmp <= 0
	case ">":
		return cmp > 0
	case ">=":
		return cmp >= 0
	default:
		return false
	}
}

func compareValues(a, b any) (int, bool) {
	if am, aok := a.(Money); aok {
		bm, bok := b.(Money)
		if !bok {
			return 0, false
		}
		cmp, err := CompareMoney(am, bm)
		if err != nil {
			return 0, false
		}
		return cmp, true
	}
	if _, bok := b.(Money); bok {
		return 0, false
	}
	if _, isDec := a.(Decimal); isDec {
		if da, aok := toDecimal(a); aok {
			if db, bok := toDecimal(b); bok {
				return CompareDecimal(da, db), true
			}
		}
		return 0, false
	}
	if _, isDec := b.(Decimal); isDec {
		if da, aok := toDecimal(a); aok {
			if db, bok := toDecimal(b); bok {
				return CompareDecimal(da, db), true
			}
		}
		return 0, false
	}
	if ai, aok := toInt64(a); aok {
		if bi, bok := toInt64(b); bok {
			switch {
			case ai < bi:
				return -1, true
			case ai > bi:
				return 1, true
			default:
				return 0, true
			}
		}
	}
	if as, aok := a.(string); aok {
		if bs, bok := b.(string); bok {
			return strings.Compare(as, bs), true
		}
	}
	if ab, aok := a.(bool); aok {
		if bb, bok := b.(bool); bok {
			if ab == bb {
				return 0, true
			}
			if !ab && bb {
				return -1, true
			}
			return 1, true
		}
	}
	return 0, false
}

func resolveParameterValue(p ParameterSpec, asOf string) (any, bool) {
	var chosen any
	var bestFrom string
	found := false
	for _, pv := range p.Values {
		if !parameterValueActive(pv, asOf) {
			continue
		}
		if !found || pv.From > bestFrom {
			chosen = pv.Value
			bestFrom = pv.From
			found = true
		}
	}
	return chosen, found
}

// parameterValueActive reports whether pv applies on asOf.
// From is inclusive. An empty To stays in force after From. A set To is
// inclusive, so the value drops out on the following day. A To that is
// not a real calendar date is treated as inactive rather than compared
// as a raw string.
func parameterValueActive(pv ParameterValue, asOf string) bool {
	if pv.From == "" || pv.From > asOf {
		return false
	}
	if pv.To == "" {
		return true
	}
	// Compare parsed calendar values so an unpadded sunset such as
	// 2026-6-30 cannot stay active after June merely because raw string
	// order puts "2026-07-01" before "2026-6-30".
	cmp, ok := compareISODates(asOf, pv.To)
	if !ok {
		return false
	}
	return cmp <= 0
}

func compareISODates(a, b string) (int, bool) {
	ay, am, ad, err := parseISODate(a)
	if err != nil {
		return 0, false
	}
	by, bm, bd, err := parseISODate(b)
	if err != nil {
		return 0, false
	}
	switch {
	case ay != by:
		if ay < by {
			return -1, true
		}
		return 1, true
	case am != bm:
		if am < bm {
			return -1, true
		}
		return 1, true
	case ad != bd:
		if ad < bd {
			return -1, true
		}
		return 1, true
	default:
		return 0, true
	}
}

func sortedKeys(m map[string]struct{}) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
