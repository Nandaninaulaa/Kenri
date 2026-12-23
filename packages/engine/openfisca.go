package engine

import (
	"errors"
	"fmt"
	"reflect"
	"strings"
)

// OpenFiscaRequest mirrors a minimal OpenFisca entity/period payload.
type OpenFiscaRequest struct {
	Persons    map[string]map[string]map[string]any `json:"persons"`
	Households map[string]map[string]map[string]any `json:"households,omitempty"`
	Period     string                               `json:"period"`
	Person     string                               `json:"person,omitempty"`
	Household  string                               `json:"household,omitempty"`
}

// EvaluateOpenFisca adapts an OpenFisca-style entity/period payload into Kenri Inputs.
func EvaluateOpenFisca(rp *Rulepack, req OpenFiscaRequest, asOf string) (Decision, error) {
	if rp == nil {
		return Decision{}, errors.New("openfisca rulepack is nil")
	}
	in := make(Inputs)
	if req.Person != "" {
		vars, ok := req.Persons[req.Person]
		if !ok {
			return Decision{}, errors.New("requested person not found in openfisca payload")
		}
		if err := mapOpenFiscaEntity(in, vars, req.Period, asOf); err != nil {
			return Decision{}, err
		}
	} else if len(req.Persons) > 0 {
		personID := ""
		for k := range req.Persons {
			if personID == "" || k < personID {
				personID = k
			}
		}
		if err := mapOpenFiscaEntity(in, req.Persons[personID], req.Period, asOf); err != nil {
			return Decision{}, err
		}
	} else if !(req.Household != "" && rulepackUsesGroupInputs(rp)) {
		return Decision{}, errors.New("openfisca payload has no persons")
	}

	if req.Household != "" {
		vars, ok := req.Households[req.Household]
		if !ok {
			return Decision{}, fmt.Errorf("requested household %q not found in openfisca payload", req.Household)
		}
		if err := mapOpenFiscaEntity(in, vars, req.Period, asOf); err != nil {
			return Decision{}, err
		}
	}

	return Evaluate(rp, in, asOf, Options{IncludeHints: true})
}

func rulepackUsesGroupInputs(rp *Rulepack) bool {
	for _, input := range rp.Inputs {
		if strings.HasPrefix(input.Type, "list<") {
			return true
		}
	}
	return false
}

func mapOpenFiscaEntity(in Inputs, vars map[string]map[string]any, period, asOf string) error {
	for varName, periods := range vars {
		if v, ok := periods[period]; ok {
			if existing, exists := in[varName]; exists && !reflect.DeepEqual(existing, v) {
				return fmt.Errorf("conflicting values for variable %q in person and household", varName)
			}
			in[varName] = v
		} else if v, ok := periods[asOf]; ok {
			if existing, exists := in[varName]; exists && !reflect.DeepEqual(existing, v) {
				return fmt.Errorf("conflicting values for variable %q in person and household", varName)
			}
			in[varName] = v
		}
	}
	return nil
}
