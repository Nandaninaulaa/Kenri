package engine

// Outcome represents the eligibility determination for a scheme evaluation.
type Outcome string

const (
	OutcomeEligible   Outcome = "eligible"
	OutcomeIneligible Outcome = "ineligible"
	OutcomeNeedsInfo  Outcome = "needs_info"
	OutcomeNotInForce Outcome = "not_in_force"
)

// Tri represents three-valued Kleene (K3) truth values.
type Tri int8

const (
	TriFalse   Tri = 0
	TriTrue    Tri = 1
	TriUnknown Tri = 2
)

// Assurance levels ordered from weakest to strongest.
const (
	AssuranceSelfDeclared      = "self_declared"
	AssurancePartiallyVerified = "partially_verified"
	AssuranceVerified          = "verified"
)

// EffectiveInterval defines the inclusive-start, optional-end validity window.
type EffectiveInterval struct {
	From string  `json:"from" yaml:"from"`
	To   *string `json:"to,omitempty" yaml:"to,omitempty"`
}

// Criterion defines a single machine-checkable or authority-verified rule.
type Criterion struct {
	ID        string `json:"id" yaml:"id"`
	Kind      string `json:"kind" yaml:"kind"` // require | exclude | verify
	When      string `json:"when,omitempty" yaml:"when,omitempty"`
	Source    string `json:"source" yaml:"source"`
	Clause    string `json:"clause" yaml:"clause"`
	ReasonKey string `json:"reason_key,omitempty" yaml:"reason_key,omitempty"`
	TextKey   string `json:"text_key,omitempty" yaml:"text_key,omitempty"`
}

// InputSpec declares an expected input field.
type InputSpec struct {
	ID       string   `json:"id" yaml:"id"`
	Type     string   `json:"type" yaml:"type"`
	Currency string   `json:"currency,omitempty" yaml:"currency,omitempty"`
	Values   []string `json:"values,omitempty" yaml:"values,omitempty"`
	PII      string   `json:"pii,omitempty" yaml:"pii,omitempty"`
	Mutable  bool     `json:"mutable,omitempty" yaml:"mutable,omitempty"`
	Ask      string   `json:"ask,omitempty" yaml:"ask,omitempty"`
}

// ParameterValue is an effective-dated constant value.
// From is inclusive. To is an optional inclusive sunset date; an empty To
// keeps the value in force after From, matching older rulepacks.
type ParameterValue struct {
	From  string `json:"from" yaml:"from"`
	To    string `json:"to,omitempty" yaml:"to,omitempty"`
	Value any    `json:"value" yaml:"value"`
}

// ParameterSpec separates effective-dated constants from rule logic.
type ParameterSpec struct {
	ID       string           `json:"id" yaml:"id"`
	Type     string           `json:"type" yaml:"type"`
	Currency string           `json:"currency,omitempty" yaml:"currency,omitempty"`
	Values   []ParameterValue `json:"values" yaml:"values"`
	Source   string           `json:"source" yaml:"source"`
	Clause   string           `json:"clause" yaml:"clause"`
}

// DerivedSpec declares a computed intermediate value.
type DerivedSpec struct {
	ID   string `json:"id" yaml:"id"`
	Expr string `json:"expr" yaml:"expr"`
}

// Rulepack is the in-memory representation of a scheme version.
type Rulepack struct {
	SchemaVersion int               `json:"schema_version" yaml:"schema_version"`
	ID            string            `json:"id" yaml:"id"`
	Version       string            `json:"version" yaml:"version"`
	Status        string            `json:"status" yaml:"status"` // draft | reviewed | source-verified | deprecated
	Jurisdiction  string            `json:"jurisdiction" yaml:"jurisdiction"`
	Authority     string            `json:"authority" yaml:"authority"`
	Effective     EffectiveInterval `json:"effective" yaml:"effective"`
	Inputs        []InputSpec       `json:"inputs" yaml:"inputs"`
	Parameters    []ParameterSpec   `json:"parameters,omitempty" yaml:"parameters,omitempty"`
	Derived       []DerivedSpec     `json:"derived,omitempty" yaml:"derived,omitempty"`
	Criteria      []Criterion       `json:"criteria" yaml:"criteria"`
}

// Inputs maps input field IDs to typed values.
type Inputs map[string]any

// Options configures Evaluate behavior.
type Options struct {
	IncludeHints bool
	// Provenances maps input ids to how each value was obtained
	// (self_declared, document_extracted, partially_verified,
	// issuer_verified, verified). Decision.Assurance is the weakest link
	// over the declared inputs actually provided; a provided input with
	// no entry counts as self_declared.
	Provenances map[string]string `json:"provenances,omitempty"`
}

// CriterionResult records the evaluated truth value of one criterion.
type CriterionResult struct {
	ID         string   `json:"id"`
	Kind       string   `json:"kind"`
	SourceID   string   `json:"source_id"`
	Clause     string   `json:"clause"`
	ReasonKey  string   `json:"reason_key,omitempty"`
	Result     Tri      `json:"result"`
	InputsUsed []string `json:"inputs_used,omitempty"`
}

// VerifyItem lists an authority-checked requirement that never blocks eligibility.
type VerifyItem struct {
	ID       string `json:"id"`
	TextKey  string `json:"text_key"`
	SourceID string `json:"source_id"`
	Clause   string `json:"clause"`
}

// Hint represents a deterministic counterfactual suggestion on a mutable input.
// Field2 is set only when two inputs must change together to restore eligibility.
type Hint struct {
	Field      string `json:"field"`
	Change     string `json:"change"` // set_to | at_most | at_least
	Value      any    `json:"value"`
	MessageKey string `json:"message_key"`
	Field2     string `json:"field2,omitempty"`
	Change2    string `json:"change2,omitempty"`
	Value2     any    `json:"value2,omitempty"`
}

// Decision is the deterministic output contract of Evaluate.
type Decision struct {
	SchemeID       string            `json:"scheme_id"`
	Version        string            `json:"version"`
	Status         string            `json:"status"`
	AsOf           string            `json:"as_of"`
	Outcome        Outcome           `json:"outcome"`
	MissingInputs  []string          `json:"missing_inputs"`
	Criteria       []CriterionResult `json:"criteria"`
	Verify         []VerifyItem      `json:"verify"`
	Hints          []Hint            `json:"hints,omitempty"`
	Assurance      string            `json:"assurance"`
	RulepackDigest string            `json:"rulepack_digest"`
	DecisionDigest string            `json:"decision_digest"`
}
