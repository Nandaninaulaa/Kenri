package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/SynthReaper/Kenri/packages/engine/rpfile"
)

// The shipped templates are pinned to the actual rulepack version and must
// map declared inputs, not guessed application-form fields or other data.
func TestShippedSchemeTemplateInputs(t *testing.T) {
	root := filepath.Join("..", "..")
	paths := map[string]string{
		"uk.universal-credit":    "uk/universal-credit",
		"us.federal.snap":        "us/federal/snap",
		"ca.federal.dental-care": "ca/federal/dental-care",
	}
	for scheme, directory := range paths {
		t.Run(scheme, func(t *testing.T) {
			raw, err := os.ReadFile(filepath.Join(root, "packages", "form-templates", scheme+".json"))
			if err != nil {
				t.Fatal(err)
			}
			var template struct {
				SchemeID string `json:"scheme_id"`
				Version  string `json:"version"`
				Fields   map[string]struct {
					From     string `json:"from"`
					Required *bool  `json:"required"`
				} `json:"fields"`
			}
			if err := json.Unmarshal(raw, &template); err != nil {
				t.Fatal(err)
			}
			if template.SchemeID != scheme || template.Version != "0.1.0" {
				t.Fatalf("unexpected template identity: %s@%s", template.SchemeID, template.Version)
			}
			doc, err := rpfile.Load(filepath.Join(root, "rulepacks", filepath.FromSlash(directory), template.Version+".yaml"))
			if err != nil {
				t.Fatal(err)
			}
			if doc.Rulepack.ID != template.SchemeID || doc.Rulepack.Version != template.Version {
				t.Fatal("template identity does not match rulepack")
			}
			inputs := make(map[string]bool, len(doc.Rulepack.Inputs))
			for _, input := range doc.Rulepack.Inputs {
				inputs[input.ID] = true
			}
			for field, spec := range template.Fields {
				if strings.TrimSpace(field) == "" || spec.Required == nil || !inputs[spec.From] {
					t.Fatalf("invalid or duplicate mapping %q from %q", field, spec.From)
				}
				delete(inputs, spec.From)
			}
			if len(inputs) != 0 {
				t.Fatalf("template omits rulepack inputs: %v", inputs)
			}
		})
	}
}
