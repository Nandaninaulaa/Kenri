package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	defaultTemplateRoot = "packages/form-templates"
	defaultListenAddr   = ":8082"
	defaultShutdownWait = 10 * time.Second
	maxRequestBodyBytes = 1 << 20 // 1 MiB
	maxTemplateBytes    = 2 << 20 // 2 MiB
	authEnvVar          = "WORKER_PACKET_AUTH_TOKEN"
)

var (
	errInvalidTemplatePath = errors.New("invalid template path")
	errTemplateEscape      = errors.New("template path escapes jail")
	errTemplateNotFound    = errors.New("template not found")
	errMissingRequired     = errors.New("missing required template field")
	errIndexNotReady       = errors.New("template index is not ready")
)

// TemplateField describes a single mapped field in a form template JSON file.
type TemplateField struct {
	From     string `json:"from"`
	Required bool   `json:"required"`
}

// FormTemplate matches the JSON schema under packages/form-templates/.
type FormTemplate struct {
	SchemeID string                   `json:"scheme_id"`
	Version  string                   `json:"version"`
	Fields   map[string]TemplateField `json:"fields"`
}

// RenderRequest is the JSON request body accepted by POST /v1/render and CLI mode.
type RenderRequest struct {
	Template string         `json:"template"`
	Data     map[string]any `json:"data"`
}

// RenderResponse is the JSON packet returned after rendering a validated template.
type RenderResponse struct {
	SchemeID string         `json:"scheme_id"`
	Version  string         `json:"version"`
	Template string         `json:"template"`
	Fields   map[string]any `json:"fields"`
}

// WorkerMetrics tracks payload-free Prometheus counters for worker-packet.
type WorkerMetrics struct {
	RenderRequests atomic.Int64
	RenderErrors   atomic.Int64
	AuthFailures   atomic.Int64
}

// Render returns Prometheus text exposition for /metrics.
func (m *WorkerMetrics) Render() string {
	if m == nil {
		m = &WorkerMetrics{}
	}
	return fmt.Sprintf(
		"# HELP kenri_worker_render_requests_total Total authenticated render requests.\n"+
			"# TYPE kenri_worker_render_requests_total counter\n"+
			"kenri_worker_render_requests_total %d\n"+
			"# HELP kenri_worker_render_errors_total Render requests that returned an error.\n"+
			"# TYPE kenri_worker_render_errors_total counter\n"+
			"kenri_worker_render_errors_total %d\n"+
			"# HELP kenri_worker_auth_failures_total Requests rejected by internal auth.\n"+
			"# TYPE kenri_worker_auth_failures_total counter\n"+
			"kenri_worker_auth_failures_total %d\n",
		m.RenderRequests.Load(), m.RenderErrors.Load(), m.AuthFailures.Load(),
	)
}

// TemplateIndex caches validated templates discovered once at startup under rootReal.
type TemplateIndex struct {
	mu       sync.RWMutex
	rootReal string
	entries  map[string]FormTemplate
}

// BuildTemplateIndex walks templateRoot once and caches all valid JSON templates.
func BuildTemplateIndex(templateRoot string) (*TemplateIndex, error) {
	if strings.TrimSpace(templateRoot) == "" {
		return nil, errInvalidTemplatePath
	}
	rootAbs, err := filepath.Abs(templateRoot)
	if err != nil {
		return nil, errInvalidTemplatePath
	}
	rootReal, err := filepath.EvalSymlinks(rootAbs)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, errTemplateNotFound
		}
		return nil, errInvalidTemplatePath
	}
	rootInfo, err := os.Stat(rootReal)
	if err != nil || !rootInfo.IsDir() {
		return nil, errInvalidTemplatePath
	}

	entries := make(map[string]FormTemplate)
	err = filepath.WalkDir(rootReal, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			return nil
		}
		if !strings.EqualFold(filepath.Ext(path), ".json") {
			return nil
		}
		tpl, err := readTemplateFile(path)
		if err != nil {
			return fmt.Errorf("load template %s: %w", filepath.Base(path), err)
		}
		entries[path] = tpl
		return nil
	})
	if err != nil {
		return nil, err
	}

	return &TemplateIndex{
		rootReal: rootReal,
		entries:  entries,
	}, nil
}

// Count returns the number of cached templates safely.
func (idx *TemplateIndex) Count() int {
	if idx == nil {
		return 0
	}
	idx.mu.RLock()
	defer idx.mu.RUnlock()
	return len(idx.entries)
}

// Lookup resolves rel through the symlink jail and returns the cached template.
func (idx *TemplateIndex) Lookup(rel string) (FormTemplate, error) {
	if idx == nil {
		return FormTemplate{}, errIndexNotReady
	}
	resolved, err := ResolveTemplatePath(idx.rootReal, rel)
	if err != nil {
		return FormTemplate{}, err
	}
	idx.mu.RLock()
	tpl, ok := idx.entries[resolved]
	idx.mu.RUnlock()
	if !ok {
		return FormTemplate{}, errTemplateNotFound
	}
	return tpl, nil
}

func readTemplateFile(safePath string) (FormTemplate, error) {
	f, err := os.Open(safePath)
	if err != nil {
		if os.IsNotExist(err) {
			return FormTemplate{}, errTemplateNotFound
		}
		return FormTemplate{}, err
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return FormTemplate{}, err
	}
	if info.IsDir() {
		return FormTemplate{}, errInvalidTemplatePath
	}
	if info.Size() > maxTemplateBytes {
		return FormTemplate{}, errors.New("template exceeds maximum size")
	}

	raw, err := io.ReadAll(io.LimitReader(f, maxTemplateBytes+1))
	if err != nil {
		return FormTemplate{}, err
	}
	if len(raw) > maxTemplateBytes {
		return FormTemplate{}, errors.New("template exceeds maximum size")
	}

	var tpl FormTemplate
	if err := json.Unmarshal(raw, &tpl); err != nil {
		return FormTemplate{}, fmt.Errorf("invalid template json: %w", err)
	}
	if tpl.Fields == nil {
		return FormTemplate{}, errors.New("template missing fields")
	}
	return tpl, nil
}

func isWithinRoot(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	if rel == "." || rel == ".." || filepath.IsAbs(rel) {
		return false
	}
	if strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return false
	}
	return true
}

// ResolveTemplatePath enforces a strict canonical symlink-safe path jail under templateRoot (ADR-0007 / §6.4).
func ResolveTemplatePath(templateRoot, rel string) (string, error) {
	if strings.TrimSpace(templateRoot) == "" || strings.TrimSpace(rel) == "" {
		return "", errInvalidTemplatePath
	}
	if strings.ContainsRune(rel, '\x00') || filepath.IsAbs(rel) {
		return "", errInvalidTemplatePath
	}

	rootAbs, err := filepath.Abs(templateRoot)
	if err != nil {
		return "", errInvalidTemplatePath
	}
	rootReal, err := filepath.EvalSymlinks(rootAbs)
	if err != nil {
		if os.IsNotExist(err) {
			return "", errTemplateNotFound
		}
		return "", errInvalidTemplatePath
	}

	cleaned := filepath.Clean(rel)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, ".."+string(filepath.Separator)) {
		return "", errTemplateEscape
	}

	targetAbs, err := filepath.Abs(filepath.Join(rootReal, cleaned))
	if err != nil {
		return "", errInvalidTemplatePath
	}
	if !isWithinRoot(rootReal, targetAbs) {
		return "", errTemplateEscape
	}

	targetReal, err := filepath.EvalSymlinks(targetAbs)
	if err != nil {
		if os.IsNotExist(err) {
			return "", errTemplateNotFound
		}
		return "", errTemplateEscape
	}
	if !isWithinRoot(rootReal, targetReal) {
		return "", errTemplateEscape
	}

	return targetReal, nil
}

// RenderWithIndex renders req using a pre-built TemplateIndex without walking disk per request.
func RenderWithIndex(idx *TemplateIndex, req RenderRequest) (RenderResponse, error) {
	if strings.TrimSpace(req.Template) == "" {
		return RenderResponse{}, errInvalidTemplatePath
	}
	if req.Data == nil {
		return RenderResponse{}, errors.New("data field is required")
	}

	tpl, err := idx.Lookup(req.Template)
	if err != nil {
		return RenderResponse{}, err
	}

	rendered := make(map[string]any, len(tpl.Fields))
	for fieldName, spec := range tpl.Fields {
		if spec.From == "" {
			return RenderResponse{}, errors.New("template field missing source key")
		}
		val, ok := req.Data[spec.From]
		if !ok || val == nil {
			if spec.Required {
				return RenderResponse{}, fmt.Errorf("%w: %s", errMissingRequired, spec.From)
			}
			continue
		}
		rendered[fieldName] = val
	}

	return RenderResponse{
		SchemeID: tpl.SchemeID,
		Version:  tpl.Version,
		Template: filepath.ToSlash(filepath.Clean(req.Template)),
		Fields:   rendered,
	}, nil
}

// RenderPacket validates the request, builds an index for templateRoot, and maps fields.
func RenderPacket(templateRoot string, req RenderRequest) (RenderResponse, error) {
	idx, err := BuildTemplateIndex(templateRoot)
	if err != nil {
		return RenderResponse{}, err
	}
	return RenderWithIndex(idx, req)
}

func authorizeBearer(expectedToken, header string) bool {
	if expectedToken == "" {
		return false
	}
	const prefix = "Bearer "
	if !strings.HasPrefix(header, prefix) {
		return false
	}
	provided := strings.TrimPrefix(header, prefix)
	if provided == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(provided), []byte(expectedToken)) == 1
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]any{
		"error": map[string]string{
			"code":    code,
			"message": message,
		},
	})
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

// WorkerConfig configures the worker HTTP handler.
type WorkerConfig struct {
	AuthToken string
	Index     *TemplateIndex
	IndexErr  error
	Metrics   *WorkerMetrics
}

// NewMux constructs the HTTP router for the packet worker using templateRoot.
func NewMux(templateRoot string, authToken ...string) http.Handler {
	token := ""
	if len(authToken) > 0 {
		token = authToken[0]
	}
	idx, err := BuildTemplateIndex(templateRoot)
	return NewMuxWithConfig(WorkerConfig{
		AuthToken: token,
		Index:     idx,
		IndexErr:  err,
		Metrics:   &WorkerMetrics{},
	})
}

// NewMuxWithConfig constructs the HTTP router with caller-owned cache, auth, and metrics.
func NewMuxWithConfig(cfg WorkerConfig) http.Handler {
	metrics := cfg.Metrics
	if metrics == nil {
		metrics = &WorkerMetrics{}
	}
	mux := http.NewServeMux()

	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeError(w, http.StatusMethodNotAllowed, "method_not_allowed", "method not allowed")
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})

	mux.HandleFunc("/readyz", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeError(w, http.StatusMethodNotAllowed, "method_not_allowed", "method not allowed")
			return
		}
		if cfg.IndexErr != nil || cfg.Index == nil {
			writeJSON(w, http.StatusServiceUnavailable, map[string]any{"status": "not_ready"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"status":    "ready",
			"templates": cfg.Index.Count(),
		})
	})

	mux.HandleFunc("/metrics", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeError(w, http.StatusMethodNotAllowed, "method_not_allowed", "method not allowed")
			return
		}
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(metrics.Render()))
	})

	mux.HandleFunc("/v1/render", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeError(w, http.StatusMethodNotAllowed, "method_not_allowed", "method not allowed")
			return
		}
		if !authorizeBearer(cfg.AuthToken, r.Header.Get("Authorization")) {
			metrics.AuthFailures.Add(1)
			writeError(w, http.StatusUnauthorized, "unauthorized", "missing or invalid authorization token")
			return
		}
		metrics.RenderRequests.Add(1)

		if !isJSONContentType(r.Header.Get("Content-Type")) {
			metrics.RenderErrors.Add(1)
			writeError(w, http.StatusUnsupportedMediaType, "unsupported_media_type", "Content-Type must be application/json")
			return
		}

		r.Body = http.MaxBytesReader(w, r.Body, maxRequestBodyBytes)
		dec := json.NewDecoder(r.Body)
		dec.DisallowUnknownFields()

		var req RenderRequest
		if err := dec.Decode(&req); err != nil {
			metrics.RenderErrors.Add(1)
			var maxBytesErr *http.MaxBytesError
			if errors.As(err, &maxBytesErr) {
				writeError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "request body exceeds size limit")
				return
			}
			writeError(w, http.StatusBadRequest, "invalid_json", "request body must be valid JSON")
			return
		}
		if err := dec.Decode(&struct{}{}); err != io.EOF {
			metrics.RenderErrors.Add(1)
			writeError(w, http.StatusBadRequest, "invalid_json", "request body must contain a single JSON object")
			return
		}

		resp, err := RenderWithIndex(cfg.Index, req)
		if err != nil {
			metrics.RenderErrors.Add(1)
			switch {
			case errors.Is(err, errIndexNotReady):
				writeError(w, http.StatusServiceUnavailable, "not_ready", "template index is unavailable")
			case errors.Is(err, errTemplateNotFound):
				writeError(w, http.StatusNotFound, "template_not_found", "requested template was not found")
			case errors.Is(err, errTemplateEscape), errors.Is(err, errInvalidTemplatePath):
				writeError(w, http.StatusBadRequest, "invalid_template", "invalid template identifier")
			case errors.Is(err, errMissingRequired):
				writeError(w, http.StatusUnprocessableEntity, "missing_required_field", "required template field is missing")
			case err.Error() == "data field is required":
				writeError(w, http.StatusBadRequest, "missing_data", "data object is required")
			default:
				writeError(w, http.StatusInternalServerError, "render_failed", "failed to render packet")
			}
			return
		}

		writeJSON(w, http.StatusOK, resp)
	})

	return mux
}

func runCLI(templateRoot string, in io.Reader, out io.Writer) error {
	raw, err := io.ReadAll(io.LimitReader(in, maxRequestBodyBytes+1))
	if err != nil {
		return err
	}
	if len(raw) > maxRequestBodyBytes {
		return errors.New("request body exceeds size limit")
	}

	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.DisallowUnknownFields()
	var req RenderRequest
	if err := dec.Decode(&req); err != nil {
		return fmt.Errorf("invalid JSON input: %w", err)
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return errors.New("input must contain a single JSON object")
	}

	resp, err := RenderPacket(templateRoot, req)
	if err != nil {
		return err
	}

	enc := json.NewEncoder(out)
	enc.SetIndent("", "  ")
	return enc.Encode(resp)
}

func newServer(addr string, handler http.Handler) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
}

// serve runs srv until ctx is cancelled, then drains in-flight requests within shutdownWait.
func serve(ctx context.Context, srv *http.Server, shutdownWait time.Duration) error {
	if shutdownWait <= 0 {
		shutdownWait = defaultShutdownWait
	}
	errCh := make(chan error, 1)
	go func() { errCh <- srv.ListenAndServe() }()

	select {
	case err := <-errCh:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), shutdownWait)
		defer cancel()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			_ = srv.Close()
			return err
		}
		if err := <-errCh; err != nil && !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	}
}

func main() {
	templateRoot := flag.String("templates", envOrDefault("TEMPLATE_ROOT", defaultTemplateRoot), "root directory for form templates")
	addr := flag.String("addr", envOrDefault("ADDR", defaultListenAddr), "HTTP listen address")
	cliMode := flag.Bool("render", false, "read a single JSON RenderRequest from stdin and write the rendered packet to stdout")
	flag.Parse()

	if *cliMode {
		if err := runCLI(*templateRoot, os.Stdin, os.Stdout); err != nil {
			log.Fatalf("render failed: %v", err)
		}
		return
	}

	authToken := strings.TrimSpace(os.Getenv(authEnvVar))
	if authToken == "" {
		log.Fatalf("%s must be set for HTTP server mode", authEnvVar)
	}

	idx, idxErr := BuildTemplateIndex(*templateRoot)
	if idxErr != nil {
		log.Printf("template index initialization failed: %v", idxErr)
	}

	mux := NewMuxWithConfig(WorkerConfig{
		AuthToken: authToken,
		Index:     idx,
		IndexErr:  idxErr,
		Metrics:   &WorkerMetrics{},
	})

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	srv := newServer(*addr, mux)
	log.Printf("worker-packet listening on %s", srv.Addr)
	if err := serve(ctx, srv, defaultShutdownWait); err != nil {
		log.Fatalf("server failed: %v", err)
	}
}

func envOrDefault(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}
