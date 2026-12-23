package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/SynthReaper/Kenri/packages/engine"
	"github.com/SynthReaper/Kenri/packages/engine/rpfile"
)

const (
	maxBodyBytes            = 1 << 20 // 1 MB
	defaultWorkerTimeout    = 5 * time.Second
	workerAuthEnvVar        = "WORKER_PACKET_AUTH_TOKEN"
	workerURLEnvVar         = "PACKET_WORKER_URL"
	workerTimeoutEnvVar     = "PACKET_WORKER_TIMEOUT"
)

// PacketWorkerConfig configures forwarding from POST /v1/packets to worker-packet.
type PacketWorkerConfig struct {
	URL        string
	AuthToken  string
	Timeout    time.Duration
	HTTPClient *http.Client
}

// APIConfig groups optional dependencies for NewMuxWithConfig.
type APIConfig struct {
	CatalogRoot string
	Metrics     *Metrics
	Worker      PacketWorkerConfig
}

type SchemeEntry struct {
	ID           string   `json:"id"`
	Jurisdiction string   `json:"jurisdiction"`
	Authority    string   `json:"authority"`
	Categories   []string `json:"categories"`
	Versions     []string `json:"versions"`
}

type evaluateRequest struct {
	Rulepack     *engine.Rulepack `json:"rulepack"`
	Inputs       engine.Inputs    `json:"inputs"`
	AsOf         string           `json:"as_of"`
	IncludeHints *bool            `json:"include_hints,omitempty"`
}

type screenRequest struct {
	Jurisdiction string            `json:"jurisdiction,omitempty"`
	Rulepacks    []engine.Rulepack `json:"rulepacks,omitempty"`
	Inputs       engine.Inputs     `json:"inputs"`
	AsOf         string            `json:"as_of"`
	IncludeHints *bool             `json:"include_hints,omitempty"`
}
type packetRequest struct {
	SchemeID string        `json:"scheme_id"`
	Version  string        `json:"version"`
	Inputs   engine.Inputs `json:"inputs"`
	AsOf     string        `json:"as_of"`
	Consent  bool          `json:"consent"`
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func isJSONContentType(header string) bool {
	if header == "" {
		return false
	}
	mediaType, _, err := mime.ParseMediaType(header)
	if err != nil {
		return false
	}
	return mediaType == "application/json"
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]any{
		"error": map[string]string{
			"code":    code,
			"message": message,
		},
	})
}

// loadCatalogAndIndex loads every rulepack under root once and produces both
// the public SchemeEntry catalog and the read-only screening index.
func loadCatalogAndIndex(root string) ([]SchemeEntry, *engine.SchemeIndex, error) {
	files, err := rpfile.FindRulepacks(root)
	if err != nil {
		return nil, nil, fmt.Errorf("find catalog rulepacks: %w", err)
	}
	if len(files) == 0 {
		return nil, nil, fmt.Errorf("no rulepacks found in catalog %q", root)
	}
	sort.Strings(files)

	byID := map[string]*SchemeEntry{}
	var order []string
	rulepacks := make([]*engine.Rulepack, 0, len(files))
	for _, path := range files {
		doc, err := rpfile.Load(path)
		if err != nil {
			return nil, nil, fmt.Errorf("load catalog rulepack %s: %w", path, err)
		}
		rp := doc.Rulepack
		if rp.ID == "" {
			return nil, nil, fmt.Errorf("catalog rulepack %s missing id", path)
		}
		entry, ok := byID[rp.ID]
		if !ok {
			entry = &SchemeEntry{ID: rp.ID, Jurisdiction: rp.Jurisdiction, Authority: rp.Authority}
			byID[rp.ID] = entry
			order = append(order, rp.ID)
			if scheme, err := rpfile.LoadScheme(filepath.Join(filepath.Dir(path), "scheme.yaml")); err == nil && scheme.ID == rp.ID {
				entry.Categories = scheme.Categories
				if entry.Authority == "" {
					entry.Authority = scheme.Authority
				}
				if entry.Jurisdiction == "" {
					entry.Jurisdiction = scheme.Jurisdiction
				}
			}
		}
		if rp.Version != "" {
			entry.Versions = append(entry.Versions, rp.Version)
		}
		rpCopy := rp
		rulepacks = append(rulepacks, &rpCopy)
	}

	out := make([]SchemeEntry, 0, len(order))
	for _, id := range order {
		entry := byID[id]
		sort.Strings(entry.Versions)
		if entry.Categories == nil {
			entry.Categories = []string{}
		}
		if entry.Versions == nil {
			entry.Versions = []string{}
		}
		out = append(out, *entry)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, engine.BuildSchemeIndex(rulepacks), nil
}

// loadCatalog builds the scheme catalog from the rulepacks under root.
func loadCatalog(root string) ([]SchemeEntry, error) {
	catalog, _, err := loadCatalogAndIndex(root)
	return catalog, err
}

// loadSchemeIndex loads the repository rulepacks once and builds a screening index.
func loadSchemeIndex(root string) (*engine.SchemeIndex, error) {
	_, idx, err := loadCatalogAndIndex(root)
	return idx, err
}

func workerConfigFromEnv() PacketWorkerConfig {
	timeout := defaultWorkerTimeout
	if raw := strings.TrimSpace(os.Getenv(workerTimeoutEnvVar)); raw != "" {
		if parsed, err := time.ParseDuration(raw); err == nil && parsed > 0 {
			timeout = parsed
		}
	}
	return PacketWorkerConfig{
		URL:       strings.TrimRight(strings.TrimSpace(os.Getenv(workerURLEnvVar)), "/"),
		AuthToken: strings.TrimSpace(os.Getenv(workerAuthEnvVar)),
		Timeout:   timeout,
	}
}

func validWorkerRenderURL(base string) (string, bool) {
	trimmed := strings.TrimRight(strings.TrimSpace(base), "/")
	if trimmed == "" {
		return "", false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return "", false
	}
	return trimmed + "/v1/render", true
}

// NewMux returns the stateless Tier 1 HTTP handler (zero request-body logging).
func NewMux(catalogRoot ...string) http.Handler {
	return NewMuxWithMetrics(&Metrics{}, catalogRoot...)
}

// NewMuxWithMetrics is NewMux with caller-owned metrics so /metrics reports
// the same counters the middleware updates.
func NewMuxWithMetrics(metrics *Metrics, catalogRoot ...string) http.Handler {
	root := os.Getenv("KENRI_CATALOG_ROOT")
	if root == "" {
		root = "../../rulepacks"
	}
	if len(catalogRoot) > 0 && catalogRoot[0] != "" {
		root = catalogRoot[0]
	}
	return NewMuxWithConfig(APIConfig{
		CatalogRoot: root,
		Metrics:     metrics,
		Worker:      workerConfigFromEnv(),
	})
}

// NewMuxWithConfig builds the API handler with single-pass rulepack loading and
// injectable packet-worker configuration.
func NewMuxWithConfig(cfg APIConfig) http.Handler {
	root := cfg.CatalogRoot
	if root == "" {
		root = os.Getenv("KENRI_CATALOG_ROOT")
		if root == "" {
			root = "../../rulepacks"
		}
	}
	metrics := cfg.Metrics
	if metrics == nil {
		metrics = &Metrics{}
	}
	catalog, schemeIndex, loadErr := loadCatalogAndIndex(root)
	catalogErr := loadErr
	indexErr := loadErr

	workerURL, workerConfigured := validWorkerRenderURL(cfg.Worker.URL)
	workerToken := strings.TrimSpace(cfg.Worker.AuthToken)
	workerTimeout := cfg.Worker.Timeout
	if workerTimeout <= 0 {
		workerTimeout = defaultWorkerTimeout
	}
	workerClient := cfg.Worker.HTTPClient
	if workerClient == nil {
		workerClient = &http.Client{Timeout: workerTimeout}
	}

	mux := http.NewServeMux()

	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"status": "ok"})
	})

	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		if catalogErr != nil || indexErr != nil {
			writeJSON(w, http.StatusServiceUnavailable, map[string]any{"status": "not_ready"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"status": "ready", "schemes": len(catalog)})
	})

	mux.HandleFunc("GET /metrics", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(metrics.Render()))
	})

	mux.HandleFunc("GET /v1/schemes", func(w http.ResponseWriter, r *http.Request) {
		if catalogErr != nil {
			writeError(w, http.StatusServiceUnavailable, "catalog_unavailable", "scheme catalog is unavailable")
			return
		}
		q := r.URL.Query()
		jur := strings.TrimSpace(q.Get("jurisdiction"))
		cat := strings.TrimSpace(q.Get("category"))
		search := strings.ToLower(strings.TrimSpace(q.Get("q")))

		page, _ := strconv.Atoi(q.Get("page"))
		if page < 1 {
			page = 1
		}
		perPage, _ := strconv.Atoi(q.Get("per_page"))
		if perPage < 1 || perPage > 100 {
			perPage = 20
		}

		var filtered []SchemeEntry
		for _, s := range catalog {
			if jur != "" && !strings.EqualFold(s.Jurisdiction, jur) {
				continue
			}
			if cat != "" {
				foundCat := false
				for _, c := range s.Categories {
					if strings.EqualFold(c, cat) {
						foundCat = true
						break
					}
				}
				if !foundCat {
					continue
				}
			}
			if search != "" && !strings.Contains(strings.ToLower(s.ID+" "+s.Authority), search) {
				continue
			}
			filtered = append(filtered, s)
		}

		total := len(filtered)

		// Clamp the page offset before multiplication
		// to prevent integer overflow.
		start := total

		if page-1 <= total/perPage {
			start = (page - 1) * perPage
		}

		// Calculate the end without overflowing.
		end := total

		if perPage <= total-start {
			end = start + perPage
		}
		totalPages := (total + perPage - 1) / perPage
		if totalPages == 0 {
			totalPages = 1
		}
		pageItems := filtered[start:end]
		if pageItems == nil {
			pageItems = []SchemeEntry{}
		}

		writeJSON(w, http.StatusOK, map[string]any{
			"data": pageItems,
			"meta": map[string]int{
				"total":       total,
				"page":        page,
				"per_page":    perPage,
				"total_pages": totalPages,
			},
		})
	})

	mux.HandleFunc("GET /v1/schemes/{id}/versions", func(w http.ResponseWriter, r *http.Request) {
		if catalogErr != nil {
			writeError(w, http.StatusServiceUnavailable, "catalog_unavailable", "scheme catalog is unavailable")
			return
		}
		id := r.PathValue("id")
		for _, s := range catalog {
			if s.ID == id {
				writeJSON(w, http.StatusOK, map[string]any{
					"data": map[string]any{
						"scheme_id": s.ID,
						"versions":  s.Versions,
					},
				})
				return
			}
		}
		writeError(w, http.StatusNotFound, "scheme_not_found", "scheme not found")
	})

	mux.HandleFunc("POST /v1/evaluate", func(w http.ResponseWriter, r *http.Request) {
		if !isJSONContentType(r.Header.Get("Content-Type")) {
			writeError(w, http.StatusUnsupportedMediaType, "unsupported_media_type", "Content-Type must be application/json")
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
		var req evaluateRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeError(w, http.StatusBadRequest, "invalid_json", "malformed request body")
			return
		}
		if req.Rulepack == nil {
			writeError(w, http.StatusUnprocessableEntity, "missing_rulepack", "rulepack is required")
			return
		}
		includeHints := true
		if req.IncludeHints != nil {
			includeHints = *req.IncludeHints
		}
		dec, err := engine.Evaluate(req.Rulepack, req.Inputs, req.AsOf, engine.Options{IncludeHints: includeHints})
		if err != nil {
			writeError(w, http.StatusUnprocessableEntity, "evaluation_error", err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"data": dec})
	})

	mux.HandleFunc(
		"POST /v1/screen",
		func(w http.ResponseWriter, r *http.Request) {
			if !isJSONContentType(r.Header.Get("Content-Type")) {
				writeError(w, http.StatusUnsupportedMediaType, "unsupported_media_type", "Content-Type must be application/json")
				return
			}
			r.Body = http.MaxBytesReader(
				w,
				r.Body,
				maxBodyBytes,
			)

			var req screenRequest

			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				writeError(
					w,
					http.StatusBadRequest,
					"invalid_json",
					"malformed request body",
				)
				return
			}

			if _, err := time.Parse(
				"2006-01-02",
				req.AsOf,
			); err != nil {
				writeError(
					w,
					http.StatusUnprocessableEntity,
					"invalid_as_of",
					"as_of must be a valid YYYY-MM-DD date",
				)
				return
			}

			jurisdiction := strings.ToUpper(
				strings.TrimSpace(req.Jurisdiction),
			)

			includeHints := true
			if req.IncludeHints != nil {
				includeHints = *req.IncludeHints
			}
			options := engine.Options{
				IncludeHints: includeHints,
			}

			var decisions []engine.Decision
			var err error

			if len(req.Rulepacks) > 0 {
				// Preserve existing explicit-rulepack screening.
				rulepacks := make(
					[]*engine.Rulepack,
					0,
					len(req.Rulepacks),
				)

				for i := range req.Rulepacks {
					rulepacks = append(
						rulepacks,
						&req.Rulepacks[i],
					)
				}

				index := engine.BuildSchemeIndex(rulepacks)

				decisions, err = index.ScreenExplicit(
					jurisdiction,
					req.Inputs,
					req.AsOf,
					options,
				)
			} else {
				// Use the server-side catalog.
				if indexErr != nil {
					writeError(
						w,
						http.StatusServiceUnavailable,
						"catalog_unavailable",
						"screening catalog is unavailable",
					)
					return
				}

				decisions, err = schemeIndex.Screen(
					jurisdiction,
					req.Inputs,
					req.AsOf,
					options,
				)
			}

			if err != nil {
				writeError(
					w,
					http.StatusUnprocessableEntity,
					"evaluation_error",
					"unable to evaluate screening request",
				)
				return
			}

			// Map iteration order is not deterministic.
			// Sort decisions for a stable API response.
			sort.SliceStable(
				decisions,
				func(i, j int) bool {
					if decisions[i].SchemeID == decisions[j].SchemeID {
						return decisions[i].Version <
							decisions[j].Version
					}

					return decisions[i].SchemeID <
						decisions[j].SchemeID
				},
			)

			if decisions == nil {
				decisions = []engine.Decision{}
			}

			writeJSON(
				w,
				http.StatusOK,
				map[string]any{
					"data": decisions,
				},
			)
		},
	)
	mux.HandleFunc("POST /v1/packets", func(
		w http.ResponseWriter,
		r *http.Request,
	) {
		r.Body = http.MaxBytesReader(
			w,
			r.Body,
			maxBodyBytes,
		)

		var req packetRequest

		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeError(
				w,
				http.StatusBadRequest,
				"invalid_json",
				"malformed request body",
			)
			return
		}

		if strings.TrimSpace(req.SchemeID) == "" ||
			strings.TrimSpace(req.Version) == "" {
			writeError(
				w,
				http.StatusUnprocessableEntity,
				"invalid_packet_request",
				"scheme_id and version are required",
			)
			return
		}

		if !req.Consent {
			writeError(
				w,
				http.StatusUnprocessableEntity,
				"consent_required",
				"explicit consent is required",
			)
			return
		}

		if _, err := time.Parse("2006-01-02", req.AsOf); err != nil {
			writeError(
				w,
				http.StatusUnprocessableEntity,
				"invalid_as_of",
				"as_of must be a valid YYYY-MM-DD date",
			)
			return
		}

		if !workerConfigured || workerToken == "" {
			writeError(
				w,
				http.StatusServiceUnavailable,
				"packet_service_unavailable",
				"packet generation service is unavailable",
			)
			return
		}

		inputs := req.Inputs
		if inputs == nil {
			inputs = engine.Inputs{}
		}
		upstreamPayload, err := json.Marshal(map[string]any{
			"template": strings.TrimSpace(req.SchemeID) + ".json",
			"data":     inputs,
		})
		if err != nil {
			writeError(w, http.StatusInternalServerError, "packet_render_failed", "unable to prepare packet request")
			return
		}

		reqCtx, cancel := context.WithTimeout(r.Context(), workerTimeout)
		defer cancel()

		upReq, err := http.NewRequestWithContext(reqCtx, http.MethodPost, workerURL, bytes.NewReader(upstreamPayload))
		if err != nil {
			writeError(w, http.StatusServiceUnavailable, "packet_service_unavailable", "packet generation service is unavailable")
			return
		}
		upReq.Header.Set("Content-Type", "application/json")
		upReq.Header.Set("Authorization", "Bearer "+workerToken)

		upResp, err := workerClient.Do(upReq)
		if err != nil {
			if errors.Is(err, context.DeadlineExceeded) || errors.Is(reqCtx.Err(), context.DeadlineExceeded) {
				writeError(w, http.StatusGatewayTimeout, "packet_timeout", "packet generation timed out")
				return
			}
			writeError(w, http.StatusBadGateway, "packet_worker_error", "packet generation service failed")
			return
		}
		defer upResp.Body.Close()

		rawBody, err := io.ReadAll(io.LimitReader(upResp.Body, maxBodyBytes+1))
		if err != nil || len(rawBody) > maxBodyBytes {
			writeError(w, http.StatusBadGateway, "packet_worker_error", "invalid response from packet service")
			return
		}

		if upResp.StatusCode != http.StatusOK {
			switch upResp.StatusCode {
			case http.StatusNotFound:
				writeError(w, http.StatusNotFound, "template_not_found", "packet template not found")
			case http.StatusUnprocessableEntity:
				writeError(w, http.StatusUnprocessableEntity, "missing_required_field", "required packet field is missing")
			case http.StatusUnauthorized, http.StatusForbidden:
				writeError(w, http.StatusBadGateway, "packet_worker_error", "packet generation service unavailable")
			default:
				writeError(w, http.StatusBadGateway, "packet_worker_error", "packet generation failed")
			}
			return
		}

		if !isJSONContentType(upResp.Header.Get("Content-Type")) {
			writeError(w, http.StatusBadGateway, "packet_worker_error", "invalid response from packet service")
			return
		}

		var rendered map[string]any
		if err := json.Unmarshal(rawBody, &rendered); err != nil {
			writeError(w, http.StatusBadGateway, "packet_worker_error", "invalid response from packet service")
			return
		}

		writeJSON(w, http.StatusOK, map[string]any{"data": rendered})
	})
	return mux
}

// newServer builds the HTTP server with bounded timeouts so slow or
// stalled clients cannot hold connections open indefinitely.
func newServer(addr string, handler http.Handler) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
}

// serve runs srv until ctx is cancelled (SIGINT/SIGTERM in main), then
// drains in-flight requests with a bounded graceful shutdown.
func serve(ctx context.Context, srv *http.Server) error {
	errCh := make(chan error, 1)
	go func() { errCh <- srv.ListenAndServe() }()
	select {
	case err := <-errCh:
		if err == http.ErrServerClosed {
			return nil
		}
		return err
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			return err
		}
		if err := <-errCh; err != http.ErrServerClosed {
			return err
		}
		return nil
	}
}

func main() {
	catalogFlag := flag.String("catalog", "", "rulepack catalog root (overrides KENRI_CATALOG_ROOT)")
	flag.Parse()

	addr := ":8080"
	if v := os.Getenv("PORT"); v != "" {
		addr = ":" + v
	}

	trusted, err := ParseTrustedProxies(os.Getenv("TRUSTED_PROXY_CIDRS"))
	if err != nil {
		log.Fatal(err)
	}

	metrics := &Metrics{}
	limiter := NewRateLimiter(60)
	handler := WrapWithMiddlewareOptions(
		NewMuxWithMetrics(metrics, *catalogFlag),
		limiter,
		metrics,
		os.Stdout,
		trusted,
	)

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	log.Printf("kenri-api listening on %s (stateless, zero body logging)", addr)
	if err := serve(ctx, newServer(addr, handler)); err != nil {
		log.Fatal(err)
	}
}
