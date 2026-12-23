package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/SynthReaper/Kenri/apps/monitor"
	"github.com/SynthReaper/Kenri/packages/engine/rpfile"
)

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

func run(
	args []string,
	stdout io.Writer,
	stderr io.Writer,
	overrideFetcher ...monitor.DigestFetcher,
) int {
	fs := flag.NewFlagSet("monitor", flag.ContinueOnError)
	fs.SetOutput(stderr)

	urls := fs.String("urls", "", "comma-separated URLs to check")
	rulepacks := fs.String("rulepacks", "", "comma-separated rulepack paths")
	inputPath := fs.String("input", "", "Path to JSON file of workspace_live_programs entries (optional; defaults to Supabase REST)")
	supabaseURL := fs.String("supabase-url", os.Getenv("SUPABASE_URL"), "Supabase project URL")
	supabaseKey := fs.String("supabase-key", firstNonEmpty(
		os.Getenv("SUPABASE_PUBLISHABLE_KEY"),
		os.Getenv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"),
		os.Getenv("SUPABASE_ANON_KEY"),
	), "Supabase publishable/anon API key")
	asOf := fs.String("as-of", time.Now().UTC().Format(time.DateOnly), "Evaluation date (YYYY-MM-DD)")
	live := fs.Bool("live", false, "Enable live upstream source-diff checks")
	allowedHosts := fs.String("allowed-hosts", "", "Comma-separated trusted source hosts for live checks")
	jsonOut := fs.Bool("json", false, "Emit JSON report instead of text")
	failOnAlerts := fs.Bool("fail-on-alerts", false, "Exit non-zero when stale or changed programs are flagged")
	failOnAlert := fs.Bool("fail-on-alert", false, "Alias of --fail-on-alerts (CI watchtower mode)")
	statePath := fs.String("state", "", "JSON state file of baseline digests for diff alerts (URL/rulepack mode)")
	workers := fs.Int("workers", 4, "Bounded concurrent workers for URL/rulepack checks")
	perHostDelay := fs.Duration("per-host-delay", 250*time.Millisecond, "Minimum spacing between requests to the same host")

	if err := fs.Parse(args); err != nil {
		if err == flag.ErrHelp {
			return 0
		}
		return 2
	}

	if (strings.TrimSpace(*urls) != "" || strings.TrimSpace(*rulepacks) != "") && strings.TrimSpace(*inputPath) == "" {
		var override monitor.DigestFetcher
		if len(overrideFetcher) > 0 {
			override = overrideFetcher[0]
		}
		return runURLAndRulepackChecks(*urls, *rulepacks, *allowedHosts, *statePath, *workers, *perHostDelay, *failOnAlerts || *failOnAlert, override, stdout, stderr)
	}

	now, err := time.Parse(time.DateOnly, *asOf)
	if err != nil {
		fmt.Fprintf(stderr, "invalid as-of date %q: %v\n", *asOf, err)
		return 2
	}

	var fetcher monitor.DigestFetcher
	if len(overrideFetcher) > 0 {
		fetcher = overrideFetcher[0]
	}
	if *live && fetcher == nil {
		hosts := splitCommaSeparated(*allowedHosts)
		if len(hosts) == 0 {
			fmt.Fprintln(stderr, "live checks require --allowed-hosts")
			return 2
		}
		fetcher = monitor.NewFetcher(hosts)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	var programs []monitor.LiveProgram
	if strings.TrimSpace(*inputPath) != "" {
		programs, err = loadProgramsFromFile(*inputPath)
	} else {
		programs, err = monitor.FetchLivePrograms(ctx, nil, *supabaseURL, *supabaseKey)
	}
	if err != nil {
		fmt.Fprintf(stderr, "load live programs: %v\n", err)
		return 1
	}

	report := monitor.CheckLivePrograms(ctx, programs, now, fetcher)

	if *jsonOut {
		enc := json.NewEncoder(stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(report); err != nil {
			fmt.Fprintf(stderr, "encode report: %v\n", err)
			return 1
		}
	} else {
		if err := writeTextReport(stdout, stderr, report); err != nil {
			fmt.Fprintf(stderr, "write report: %v\n", err)
			return 1
		}
	}

	if report.Errors > 0 || ((*failOnAlerts || *failOnAlert) && report.FlaggedCount > 0) {
		return 1
	}
	return 0
}

func runURLAndRulepackChecks(urlsRaw, rulepacksRaw, allowedHostsRaw, statePath string, workers int, perHostDelay time.Duration, failOnAlert bool, override monitor.DigestFetcher, stdout, stderr io.Writer) int {
	rulepackPaths := splitCommaSeparated(rulepacksRaw)

	targets := splitCommaSeparated(urlsRaw)
	rulepackURLs := []string{}
	reviewDueByURL := map[string]string{}
	hadRulepackError := false
	for _, path := range rulepackPaths {
		urlsFromPack, reviewDue, err := loadRulepackSources(path)
		if err != nil {
			fmt.Fprintf(stderr, "error loading rulepack %s: %v\n", path, err)
			hadRulepackError = true
			continue
		}
		for _, u := range urlsFromPack {
			targets = append(targets, u)
			rulepackURLs = append(rulepackURLs, u)
			if reviewDue != "" {
				reviewDueByURL[u] = reviewDue
			}
		}
	}

	allowedHostValues := splitCommaSeparated(allowedHostsRaw)
	if len(allowedHostValues) == 0 {
		// Only rulepack sources auto-allow their hosts, as before;
		// explicit --urls still need --allowed-hosts so the allowlist
		// cannot be widened by the URLs being checked.
		allowedHostValues = sourceHosts(rulepackURLs)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	f := monitor.NewFetcher(allowedHostValues)
	var fetcher monitor.DigestFetcher = f
	if override != nil {
		fetcher = override
	}

	var state *monitor.WatchState
	if statePath != "" {
		var err error
		state, err = monitor.LoadWatchState(statePath)
		if err != nil {
			fmt.Fprintf(stderr, "load watch state: %v\n", err)
			return 1
		}
		// Prime conditional GETs from the persisted baseline.
		for u, entry := range state.Entries {
			f.SeedValidators(u, entry.ETag, entry.LastModified, entry.Digest)
		}
	}

	observations := monitor.CheckURLs(ctx, fetcher, targets, workers, perHostDelay)
	for i := range observations {
		observations[i].ReviewDue = reviewDueByURL[observations[i].URL]
	}

	enc := json.NewEncoder(stdout)
	enc.SetIndent("", "  ")
	exitCode := 0
	if hadRulepackError {
		exitCode = 1
	}
	if state != nil {
		alerts := monitor.DiffWatch(state, observations, time.Now())
		report := map[string]any{"results": observations, "alerts": alerts}
		if err := enc.Encode(report); err != nil {
			fmt.Fprintf(stderr, "error writing results: %v\n", err)
			return 1
		}
		if err := state.Save(statePath); err != nil {
			fmt.Fprintf(stderr, "save watch state: %v\n", err)
			return 1
		}
		if failOnAlert && len(alerts) > 0 {
			exitCode = 1
		}
		return exitCode
	}

	results := make([]map[string]string, 0, len(observations))
	for _, obs := range observations {
		results = append(results, map[string]string{
			"url": obs.URL, "digest": obs.Digest, "status": obs.Status,
		})
	}
	if err := enc.Encode(results); err != nil {
		fmt.Fprintf(stderr, "error writing results: %v\n", err)
		return 1
	}
	return exitCode
}

func writeTextReport(stdout, stderr io.Writer, report monitor.MonitorReport) error {
	for _, f := range report.Findings {
		if f.ReviewError != "" {
			if _, err := fmt.Fprintf(stderr, "REVIEW ERROR [%s]: %s\n", f.SchemeID, f.ReviewError); err != nil {
				return err
			}
		} else if f.ReviewAlert != nil && f.ReviewAlert.NeedsReview() {
			if _, err := fmt.Fprintf(
				stdout,
				"REVIEW [%s]: %s review_by=%s days_remaining=%d url=%s\n",
				f.SchemeID,
				f.ReviewAlert.Status,
				f.ReviewAlert.ReviewBy,
				f.ReviewAlert.DaysRemaining,
				f.SourceURL,
			); err != nil {
				return err
			}
		}

		for _, sa := range f.SourceAlerts {
			if sa.NeedsReview() {
				if _, err := fmt.Fprintf(
					stdout,
					"SOURCE [%s]: %s url=%s previous=%s current=%s\n",
					f.SchemeID,
					sa.Status,
					sa.URL,
					sa.PreviousDigest,
					sa.CurrentDigest,
				); err != nil {
					return err
				}
			}
		}

		for _, se := range f.SourceErrors {
			if _, err := fmt.Fprintf(stderr, "SOURCE ERROR [%s]: %s\n", f.SchemeID, se); err != nil {
				return err
			}
		}
	}

	_, err := fmt.Fprintf(
		stdout,
		"monitor summary: programs=%d flagged=%d review_alerts=%d source_alerts=%d errors=%d\n",
		report.Total,
		report.FlaggedCount,
		report.ReviewAlerts,
		report.SourceAlerts,
		report.Errors,
	)
	return err
}

func loadProgramsFromFile(path string) ([]monitor.LiveProgram, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var programs []monitor.LiveProgram
	if err := json.Unmarshal(data, &programs); err != nil {
		return nil, err
	}
	return programs, nil
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func sourceHosts(rawURLs []string) []string {
	var hosts []string
	seen := make(map[string]bool)
	for _, rawURL := range rawURLs {
		u, err := url.Parse(rawURL)
		if err != nil || u.Hostname() == "" {
			continue
		}
		host := strings.ToLower(u.Hostname())
		if !seen[host] {
			seen[host] = true
			hosts = append(hosts, host)
		}
	}
	return hosts
}

func splitCommaSeparated(raw string) []string {
	var values []string
	for _, value := range strings.Split(raw, ",") {
		value = strings.TrimSpace(value)
		if value != "" {
			values = append(values, value)
		}
	}
	return values
}

// loadRulepackSources parses a rulepack with rpfile.Load (the canonical
// parser) instead of manual YAML line scanning, returning its official
// source URLs and review deadline.
func loadRulepackSources(path string) ([]string, string, error) {
	doc, err := rpfile.Load(path)
	if err != nil {
		return nil, "", err
	}
	var urls []string
	for _, src := range doc.Sources {
		if strings.HasPrefix(src.URL, "http") {
			urls = append(urls, src.URL)
		}
	}
	return urls, doc.ReviewDeadline(), nil
}

func extractSourceURLsFromRulepack(path string) ([]string, error) {
	urls, _, err := loadRulepackSources(path)
	return urls, err
}
