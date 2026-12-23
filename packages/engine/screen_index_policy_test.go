package engine

import (
	"reflect"
	"testing"
)

func TestScreenInputPolicies(t *testing.T) {
	rp := &Rulepack{
		Inputs: []InputSpec{
			{ID: "dob", Type: "date"},
			{ID: "as_of", Type: "date"},
			{ID: "age", Type: "int"},
			{ID: "income_cap", Type: "money"},
		},
		Derived: []DerivedSpec{
			{ID: "age"},
		},
		Parameters: []ParameterSpec{
			{ID: "income_cap"},
		},
	}

	original := Inputs{
		"dob":        "2015-01-01",
		"enrolled":   true,
		"as_of":      "2040-12-10",
		"age":        99,
		"income_cap": 99999999,
	}

	cases := []struct {
		name   string
		filter func(*Rulepack, Inputs) Inputs
		want   Inputs
	}{
		{
			name:   "catalog allowlist",
			filter: declaredScreenInputs,
			want: Inputs{
				"dob": "2015-01-01",
			},
		},
		{
			name:   "explicit compatibility",
			filter: explicitScreenInputs,
			want: Inputs{
				"dob":      "2015-01-01",
				"enrolled": true,
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := tc.filter(rp, original)

			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf(
					"unexpected inputs: got %v, want %v",
					got,
					tc.want,
				)
			}

			for _, key := range []string{
				"as_of",
				"age",
				"income_cap",
			} {
				if _, exists := got[key]; exists {
					t.Errorf(
						"reserved input %q was not removed",
						key,
					)
				}
			}

			// Modifying the filtered map must not modify
			// the caller's original input map.
			got["dob"] = "2000-01-01"

			if original["dob"] != "2015-01-01" {
				t.Fatal("original inputs were modified")
			}
		})
	}
}

func TestBuildSchemeIndexSkipsNilRulepacks(t *testing.T) {
	rp := &Rulepack{Jurisdiction: " in-ka "}

	idx := BuildSchemeIndex([]*Rulepack{nil, rp, nil})

	want := map[string][]*Rulepack{"IN-KA": {rp}}
	if !reflect.DeepEqual(idx.ByJurisdiction, want) {
		t.Fatalf("unexpected index: got %v, want %v", idx.ByJurisdiction, want)
	}

	if got := BuildSchemeIndex([]*Rulepack{nil}).ByJurisdiction; len(got) != 0 {
		t.Fatalf("an all-nil slice must give an empty index, got %v", got)
	}
}
