package main

import (
	"fmt"
	"os"

	"github.com/SynthReaper/Kenri/packages/engine/rpfile"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "--freshness" {
		os.Exit(runFreshness(os.Args[2:], os.Stdout, os.Stderr))
	}
	if len(os.Args) < 3 {
		fmt.Fprintln(os.Stderr, "usage: rulepack-diff <old.yaml> <new.yaml>")
		os.Exit(2)
	}
	oldDoc, err := rpfile.Load(os.Args[1])
	if err != nil {
		fmt.Fprintf(os.Stderr, "load old: %v\n", err)
		os.Exit(1)
	}
	newDoc, err := rpfile.Load(os.Args[2])
	if err != nil {
		fmt.Fprintf(os.Stderr, "load new: %v\n", err)
		os.Exit(1)
	}
	report, err := diffDocuments(oldDoc, newDoc)
	for _, line := range report.Lines {
		fmt.Println(line)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "rulepack-diff: %v\n", err)
		os.Exit(1)
	}
	fmt.Printf("rulepack-diff summary: +%d gained, -%d lost, %d changed, %d tests added, %d removed, %d renamed\n",
		report.Gained, report.Lost, report.Changed,
		report.AddedTests, report.RemovedTests, report.RenamedTests)
}
