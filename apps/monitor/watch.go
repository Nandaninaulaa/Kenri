package monitor

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// WatchEntry is the persisted baseline for one official source URL.
type WatchEntry struct {
	Digest       string `json:"digest"`
	ETag         string `json:"etag,omitempty"`
	LastModified string `json:"last_modified,omitempty"`
	ReviewDue    string `json:"review_due,omitempty"`
	CheckedAt    string `json:"checked_at"`
}

// WatchState is the JSON state file: baseline digests keyed by source URL,
// so a later run can diff against the previous snapshot instead of only
// printing fresh digests.
type WatchState struct {
	Version int                   `json:"version"`
	Entries map[string]WatchEntry `json:"entries"`
}

// LoadWatchState reads a state file. A missing file is a fresh baseline,
// not an error; a corrupt file is an error so baselines are never silently
// reset.
func LoadWatchState(path string) (*WatchState, error) {
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return &WatchState{Version: 1, Entries: map[string]WatchEntry{}}, nil
	}
	if err != nil {
		return nil, err
	}
	var state WatchState
	if err := json.Unmarshal(data, &state); err != nil {
		return nil, fmt.Errorf("parse watch state %s: %w", path, err)
	}
	if state.Entries == nil {
		state.Entries = map[string]WatchEntry{}
	}
	if state.Version == 0 {
		state.Version = 1
	}
	return &state, nil
}

// Save writes the state file atomically (temp file + rename in the same
// directory) so a crashed CI run cannot leave a half-written baseline.
func (s *WatchState) Save(path string) error {
	data, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".monitor-state-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}

// Observation is one checked source in a watch run.
type Observation struct {
	URL       string `json:"url"`
	Digest    string `json:"digest,omitempty"`
	ETag      string `json:"etag,omitempty"`
	LastMod   string `json:"last_modified,omitempty"`
	ReviewDue string `json:"review_due,omitempty"`
	Status    string `json:"status"` // ok, or the fetch error
}

// Alert kinds emitted by DiffWatch.
const (
	AlertChanged    = "changed"
	AlertNew        = "new"
	AlertReviewDue  = "review_due"
	AlertFetchError = "fetch_failed"
)

// WatchAlert is a structured diff/review alert for CI or humans.
type WatchAlert struct {
	Type           string `json:"type"`
	URL            string `json:"url"`
	PreviousDigest string `json:"previous_digest,omitempty"`
	CurrentDigest  string `json:"current_digest,omitempty"`
	ReviewDue      string `json:"review_due,omitempty"`
	Detail         string `json:"detail,omitempty"`
}

// DiffWatch compares observations against the baseline, returns alerts, and
// folds successful observations into the baseline in place. Failed fetches
// alert but never overwrite the previous digest. A review_due alert fires
// when the rulepack review deadline is within ReviewWarningDays (or past).
func DiffWatch(state *WatchState, observations []Observation, now time.Time) []WatchAlert {
	if state.Entries == nil {
		state.Entries = map[string]WatchEntry{}
	}
	alerts := []WatchAlert{}
	for _, obs := range observations {
		prev, tracked := state.Entries[obs.URL]
		if obs.Status != "ok" || obs.Digest == "" {
			alerts = append(alerts, WatchAlert{
				Type: AlertFetchError, URL: obs.URL,
				PreviousDigest: prev.Digest, Detail: obs.Status,
			})
			continue
		}
		switch {
		case !tracked:
			alerts = append(alerts, WatchAlert{
				Type: AlertNew, URL: obs.URL, CurrentDigest: obs.Digest,
			})
		case !strings.EqualFold(prev.Digest, obs.Digest):
			alerts = append(alerts, WatchAlert{
				Type: AlertChanged, URL: obs.URL,
				PreviousDigest: prev.Digest, CurrentDigest: obs.Digest,
			})
		}
		if obs.ReviewDue != "" {
			if review, err := CheckReviewDeadline(obs.ReviewDue, now); err == nil && review.NeedsReview() {
				alerts = append(alerts, WatchAlert{
					Type: AlertReviewDue, URL: obs.URL, ReviewDue: obs.ReviewDue,
					Detail: string(review.Status),
				})
			}
		}
		entry := WatchEntry{
			Digest: obs.Digest, ETag: obs.ETag, LastModified: obs.LastMod,
			ReviewDue: obs.ReviewDue, CheckedAt: now.UTC().Format(time.RFC3339),
		}
		if prev.Digest == obs.Digest {
			if entry.ETag == "" {
				entry.ETag = prev.ETag
			}
			if entry.LastModified == "" {
				entry.LastModified = prev.LastModified
			}
		}
		if entry.ReviewDue == "" {
			entry.ReviewDue = prev.ReviewDue
		}
		state.Entries[obs.URL] = entry
	}
	sort.Slice(alerts, func(i, j int) bool {
		if alerts[i].URL != alerts[j].URL {
			return alerts[i].URL < alerts[j].URL
		}
		return alerts[i].Type < alerts[j].Type
	})
	return alerts
}

// CheckURLs fetches digests with a bounded worker pool. Requests to the
// same host are spaced by perHostDelay (politeness); different hosts run in
// parallel. Results keep input order; duplicate URLs are fetched once.
func CheckURLs(ctx context.Context, fetcher DigestFetcher, urls []string, workers int, perHostDelay time.Duration) []Observation {
	if workers < 1 {
		workers = 1
	}
	unique := make([]string, 0, len(urls))
	seen := map[string]bool{}
	for _, u := range urls {
		u = strings.TrimSpace(u)
		if u == "" || seen[u] {
			continue
		}
		seen[u] = true
		unique = append(unique, u)
	}
	results := make([]Observation, len(unique))

	var hostMu sync.Mutex
	hostNext := map[string]time.Time{}
	waitTurn := func(raw string) error {
		if perHostDelay <= 0 {
			return nil
		}
		host := raw
		if u, err := url.Parse(raw); err == nil && u.Host != "" {
			host = strings.ToLower(u.Host)
		}
		hostMu.Lock()
		now := time.Now()
		start := hostNext[host]
		if start.Before(now) {
			start = now
		}
		hostNext[host] = start.Add(perHostDelay)
		hostMu.Unlock()
		if delay := time.Until(start); delay > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(delay):
			}
		}
		return nil
	}

	jobs := make(chan int)
	var wg sync.WaitGroup
	for w := 0; w < workers && w < len(unique); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range jobs {
				raw := unique[i]
				obs := Observation{URL: raw, Status: "ok"}
				if err := waitTurn(raw); err != nil {
					obs.Status = err.Error()
					results[i] = obs
					continue
				}
				digest, err := fetcher.FetchDigest(ctx, raw)
				if err != nil {
					obs.Status = err.Error()
				} else {
					obs.Digest = digest
					if vf, ok := fetcher.(interface {
						Validators(string) (string, string, bool)
					}); ok {
						obs.ETag, obs.LastMod, _ = vf.Validators(raw)
					}
				}
				results[i] = obs
			}
		}()
	}
	for i := range unique {
		jobs <- i
	}
	close(jobs)
	wg.Wait()
	return results
}
