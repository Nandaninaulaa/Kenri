//go:build js && wasm

package main

import (
	"encoding/json"
	"syscall/js"

	"github.com/SynthReaper/Kenri/packages/engine"
)

type wasmOptions struct {
	IncludeHints bool `json:"include_hints"`
}

func marshalError(msg string) string {
	out, err := json.Marshal(map[string]string{"error": msg})
	if err != nil {
		return `{"error":"serialization failed"}`
	}
	return string(out)
}

func parseWasmOptions(args []js.Value, index int) (engine.Options, error) {
	if len(args) <= index || args[index].IsUndefined() || args[index].IsNull() {
		return engine.Options{}, nil
	}
	raw := args[index].String()
	if raw == "" {
		return engine.Options{}, nil
	}
	var opts wasmOptions
	if err := json.Unmarshal([]byte(raw), &opts); err != nil {
		return engine.Options{}, err
	}
	return engine.Options{IncludeHints: opts.IncludeHints}, nil
}

func main() {
	js.Global().Set("kenriEvaluate", js.FuncOf(func(_ js.Value, args []js.Value) any {
		if len(args) < 3 {
			return marshalError("expected (rulepackJson, inputsJson, asOf[, optionsJson])")
		}
		var rp engine.Rulepack
		if err := json.Unmarshal([]byte(args[0].String()), &rp); err != nil {
			return marshalError("invalid rulepack json")
		}
		var in engine.Inputs
		if err := json.Unmarshal([]byte(args[1].String()), &in); err != nil {
			return marshalError("invalid inputs json")
		}
		opts, err := parseWasmOptions(args, 3)
		if err != nil {
			return marshalError("invalid options json")
		}
		dec, err := engine.Evaluate(&rp, in, args[2].String(), opts)
		if err != nil {
			return marshalError(err.Error())
		}
		out, err := json.Marshal(dec)
		if err != nil {
			return marshalError("failed to serialize decision")
		}
		return string(out)
	}))

	js.Global().Set("kenriScreen", js.FuncOf(func(_ js.Value, args []js.Value) any {
		if len(args) < 4 {
			return marshalError("expected (rulepacksJson, jurisdiction, inputsJson, asOf[, optionsJson])")
		}
		var rps []*engine.Rulepack
		if err := json.Unmarshal([]byte(args[0].String()), &rps); err != nil {
			return marshalError("invalid rulepacks json")
		}
		jurisdiction := args[1].String()
		var in engine.Inputs
		if err := json.Unmarshal([]byte(args[2].String()), &in); err != nil {
			return marshalError("invalid inputs json")
		}
		asOf := args[3].String()
		opts, err := parseWasmOptions(args, 4)
		if err != nil {
			return marshalError("invalid options json")
		}
		for _, rp := range rps {
			if rp == nil {
				return marshalError("rulepack entry must not be null")
			}
		}
		idx := engine.BuildSchemeIndex(rps)
		decisions, err := idx.Screen(jurisdiction, in, asOf, opts)
		if err != nil {
			return marshalError(err.Error())
		}
		out, err := json.Marshal(decisions)
		if err != nil {
			return marshalError("failed to serialize screen decisions")
		}
		return string(out)
	}))

	select {}
}
