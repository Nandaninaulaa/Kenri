package engine

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"reflect"
	"sort"
	"strings"
)

// CompiledRulepack is a Rulepack with its Derived and Criteria expressions
// parsed and validated once, so repeated evaluations (Screen over a catalog,
// counterfactual hints, WASM checks) do not re-parse on every call.
//
// A CompiledRulepack is safe for concurrent Evaluate calls: the parsed ASTs
// are read-only and all per-evaluation state lives in a fresh evalCtx.
// Callers must not mutate the underlying Rulepack after Compile; compile a
// new one instead, since the digest is taken at compile time.
type CompiledRulepack struct {
	rp       *Rulepack
	digest   string
	derived  map[string]*exprNode
	criteria []compiledCriterion
	verify   []VerifyItem
}

type compiledCriterion struct {
	criterion Criterion
	ast       *exprNode // nil for verify criteria, which are never evaluated
}

// Compile parses and validates rp's Derived and Criteria expressions once.
// It fails on a nil rulepack, duplicate derived/criterion ids, unparsable
// expressions, a require/exclude criterion without a `when`, and derived
// expressions that reference each other in a cycle.
func Compile(rp *Rulepack) (*CompiledRulepack, error) {
	if rp == nil {
		return nil, errors.New("rulepack is nil")
	}
	c := &CompiledRulepack{
		rp:      rp,
		digest:  sha256HexJSON(rp),
		derived: make(map[string]*exprNode, len(rp.Derived)),
		verify:  []VerifyItem{},
	}
	for _, d := range rp.Derived {
		if _, dup := c.derived[d.ID]; dup {
			return nil, fmt.Errorf("duplicate derived id %q", d.ID)
		}
		node, err := parseExpr(d.Expr)
		if err != nil {
			return nil, fmt.Errorf("derived %q: %w", d.ID, err)
		}
		c.derived[d.ID] = node
	}
	if err := c.checkDerivedCycles(); err != nil {
		return nil, err
	}
	seenCriteria := make(map[string]struct{}, len(rp.Criteria))
	for _, crit := range rp.Criteria {
		if _, dup := seenCriteria[crit.ID]; dup {
			return nil, fmt.Errorf("duplicate criterion id %q", crit.ID)
		}
		seenCriteria[crit.ID] = struct{}{}
		if crit.Kind == "verify" {
			c.verify = append(c.verify, VerifyItem{
				ID:       crit.ID,
				TextKey:  crit.TextKey,
				SourceID: crit.Source,
				Clause:   crit.Clause,
			})
			c.criteria = append(c.criteria, compiledCriterion{criterion: crit})
			continue
		}
		if strings.TrimSpace(crit.When) == "" {
			return nil, fmt.Errorf("criterion %q: when is required for kind %q", crit.ID, crit.Kind)
		}
		ast, err := parseExpr(crit.When)
		if err != nil {
			return nil, fmt.Errorf("criterion %q: %w", crit.ID, err)
		}
		c.criteria = append(c.criteria, compiledCriterion{criterion: crit, ast: ast})
	}
	return c, nil
}

// Rulepack returns the rulepack this compiled form was built from.
func (c *CompiledRulepack) Rulepack() *Rulepack { return c.rp }

// Digest returns the rulepack digest captured at compile time.
func (c *CompiledRulepack) Digest() string { return c.digest }

// checkDerivedCycles rejects derived expressions that (transitively)
// reference themselves, naming the cycle instead of relying on the
// evaluation fuel limit to trip at runtime.
func (c *CompiledRulepack) checkDerivedCycles() error {
	const (
		visiting = 1
		done     = 2
	)
	state := make(map[string]int, len(c.derived))
	var stack []string
	var visit func(id string) error
	visit = func(id string) error {
		switch state[id] {
		case done:
			return nil
		case visiting:
			start := 0
			for i, s := range stack {
				if s == id {
					start = i
					break
				}
			}
			cycle := append(append([]string{}, stack[start:]...), id)
			return fmt.Errorf("derived cycle detected: %s", strings.Join(cycle, " -> "))
		}
		state[id] = visiting
		stack = append(stack, id)
		refs := []string{}
		collectIdents(c.derived[id], &refs)
		sort.Strings(refs)
		for _, ref := range refs {
			if _, isDerived := c.derived[ref]; isDerived {
				if err := visit(ref); err != nil {
					return err
				}
			}
		}
		stack = stack[:len(stack)-1]
		state[id] = done
		return nil
	}
	ids := make([]string, 0, len(c.derived))
	for id := range c.derived {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		if err := visit(id); err != nil {
			return err
		}
	}
	return nil
}

func collectIdents(n *exprNode, out *[]string) {
	if n == nil {
		return
	}
	if n.kind == nodeIdent {
		if name, ok := n.val.(string); ok {
			*out = append(*out, name)
		}
	}
	collectIdents(n.left, out)
	collectIdents(n.right, out)
	for _, a := range n.args {
		collectIdents(a, out)
	}
}

// validateInputs checks provided values against the declared InputSpecs.
// Missing (or nil) values are not an error — they surface as needs_info via
// Kleene evaluation. Undeclared inputs are left alone for forward
// compatibility, as are declared types this engine does not know yet.
func (c *CompiledRulepack) validateInputs(in Inputs) error {
	for _, spec := range c.rp.Inputs {
		v, ok := in[spec.ID]
		if !ok || v == nil {
			continue
		}
		if err := validateInputValue(spec, v); err != nil {
			return err
		}
	}
	return nil
}

func validateInputValue(spec InputSpec, v any) error {
	switch spec.Type {
	case "bool":
		if _, ok := v.(bool); !ok {
			return inputTypeError(spec, v)
		}
	case "int":
		if _, ok := toInt64(v); !ok {
			return inputTypeError(spec, v)
		}
	case "money":
		if m, ok := v.(Money); ok {
			if spec.Currency != "" && !strings.EqualFold(m.Currency, spec.Currency) {
				return fmt.Errorf("input %q: currency %q does not match declared %q", spec.ID, m.Currency, spec.Currency)
			}
			return nil
		}
		// Money is integer minor units; a fractional float would otherwise
		// be silently truncated by toInt64.
		if _, ok := toInt64(v); !ok {
			return inputTypeError(spec, v)
		}
	case "decimal":
		if !isNumericValue(v) {
			return inputTypeError(spec, v)
		}
	case "date":
		s, ok := v.(string)
		if !ok {
			return inputTypeError(spec, v)
		}
		if _, _, _, err := parseISODate(s); err != nil {
			return fmt.Errorf("input %q: %q is not a valid YYYY-MM-DD date", spec.ID, s)
		}
	case "enum":
		s, ok := v.(string)
		if !ok {
			return inputTypeError(spec, v)
		}
		if len(spec.Values) > 0 {
			for _, allowed := range spec.Values {
				if s == allowed {
					return nil
				}
			}
			return fmt.Errorf("input %q: %q is not one of [%s]", spec.ID, s, strings.Join(spec.Values, ", "))
		}
	case "string", "text":
		if _, ok := v.(string); !ok {
			return inputTypeError(spec, v)
		}
	default:
		if spec.Type == "list" || strings.HasPrefix(spec.Type, "list<") {
			rv := reflect.ValueOf(v)
			if rv.Kind() != reflect.Slice && rv.Kind() != reflect.Array {
				return inputTypeError(spec, v)
			}
		}
	}
	return nil
}

func inputTypeError(spec InputSpec, v any) error {
	return fmt.Errorf("input %q: expected %s, got %T (%v)", spec.ID, spec.Type, v, v)
}

func isNumericValue(v any) bool {
	switch n := v.(type) {
	case int, int64, Decimal:
		return true
	case float64:
		return !math.IsNaN(n) && !math.IsInf(n, 0)
	case json.Number:
		_, err := n.Float64()
		return err == nil
	default:
		return false
	}
}

// assuranceFor computes weakest-link assurance over the declared inputs
// actually provided, mirroring packages/consent computeDecisionAssurance:
// a provided input with no (or an unknown) provenance counts as
// self_declared, so `verified` requires every provided input to be verified.
func (c *CompiledRulepack) assuranceFor(in Inputs, provenances map[string]string) string {
	if len(provenances) == 0 {
		return AssuranceSelfDeclared
	}
	weakest := 2
	seen := false
	for _, spec := range c.rp.Inputs {
		if v, ok := in[spec.ID]; !ok || v == nil {
			continue
		}
		seen = true
		if r := provenanceRank(provenances[spec.ID]); r < weakest {
			weakest = r
		}
	}
	if !seen {
		return AssuranceSelfDeclared
	}
	switch weakest {
	case 2:
		return AssuranceVerified
	case 1:
		return AssurancePartiallyVerified
	default:
		return AssuranceSelfDeclared
	}
}

func provenanceRank(p string) int {
	switch p {
	case AssuranceVerified, "issuer_verified":
		return 2
	case AssurancePartiallyVerified, "document_extracted":
		return 1
	default:
		return 0
	}
}
