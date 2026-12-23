package monitor

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"
)

type robotsEntry struct {
	body      string
	allowAll  bool // robots.txt was 404: everything allowed
	fetchedAt time.Time
}

// IsAllowedByRobots checks whether a path is allowed by robots.txt rules.
func IsAllowedByRobots(robotsTxt, path string) bool {
	return isAllowedByRobotsRules(robotsTxt, path)
}

// CheckRobots checks the origin's robots.txt for the requested URL.
func (f *Fetcher) CheckRobots(ctx context.Context, rawURL string) (bool, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return false, err
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return false, fmt.Errorf("unsupported scheme %q", u.Scheme)
	}
	if u.Host == "" {
		return false, fmt.Errorf("URL has no host")
	}
	if err := f.validateURL(u); err != nil {
		return false, err
	}
	if f.Client == nil {
		return false, fmt.Errorf("fetcher has no HTTP client")
	}

	path := u.EscapedPath()
	if path == "" {
		path = "/"
	}
	if u.RawQuery != "" {
		path += "?" + u.RawQuery
	}
	origin := u.Scheme + "://" + u.Host
	ttl := f.RobotsTTL
	if ttl <= 0 {
		ttl = time.Hour
	}
	f.mu.Lock()
	entry, hit := f.robots[origin]
	f.mu.Unlock()
	if hit && time.Since(entry.fetchedAt) < ttl {
		if entry.allowAll {
			return true, nil
		}
		return IsAllowedByRobots(entry.body, path), nil
	}

	robotsURL := &url.URL{
		Scheme: u.Scheme,
		Host:   u.Host,
		Path:   "/robots.txt",
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, robotsURL.String(), nil)
	if err != nil {
		return false, err
	}
	req.Header.Set("User-Agent", UserAgent)

	resp, err := f.Client.Do(req)
	if err != nil {
		return false, err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		f.storeRobots(origin, robotsEntry{allowAll: true, fetchedAt: time.Now()})
		return true, nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return false, fmt.Errorf("robots.txt returned HTTP status %d", resp.StatusCode)
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, MaxResponseBytes+1))
	if err != nil {
		return false, err
	}
	if len(body) > MaxResponseBytes {
		return false, fmt.Errorf("robots.txt exceeds %d bytes", MaxResponseBytes)
	}

	f.storeRobots(origin, robotsEntry{body: string(body), fetchedAt: time.Now()})
	return IsAllowedByRobots(string(body), path), nil
}

func (f *Fetcher) storeRobots(origin string, entry robotsEntry) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.robots == nil {
		f.robots = map[string]robotsEntry{}
	}
	if _, exists := f.robots[origin]; !exists {
		evictOldest(f.robots, MaxRobotsCacheSize)
	}
	f.robots[origin] = entry
}
