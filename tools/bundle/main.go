package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"flag"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/SynthReaper/Kenri/packages/engine"
	"github.com/SynthReaper/Kenri/packages/engine/rpfile"
)

const (
	envBundleKey       = "KENRI_BUNDLE_KEY"
	envBundleKID       = "KENRI_BUNDLE_KID"
	envBundleEphemeral = "KENRI_BUNDLE_EPHEMERAL"
	ephemeralKID       = "ephemeral"
)

type bundleManifest struct {
	Entries   map[string]string `json:"entries"`
	Rulepacks []engine.Rulepack `json:"rulepacks"`
	Signature string            `json:"signature_hex"`
	PublicKey string            `json:"public_key_pem,omitempty"`
	KID       string            `json:"kid,omitempty"`
}

type signOptions struct {
	KeySource string
	KID       string
	Ephemeral bool
	Target    string
}

type regionalBundleEntry struct {
	Slug string `json:"slug"`
	ReviewDue string `json:"review_due"`
	SHA256 string `json:"sha256"`
}
type regionalBundlePayload struct {
	Region string `json:"region"`
	CreatedAt string `json:"created_at"`
	WASMSHA256 string `json:"wasm_sha256"`
	Rulepacks []regionalBundleEntry `json:"rulepacks"`
}
type regionalBundleFile struct {
	Payload regionalBundlePayload `json:"payload"`
	Signature string `json:"signature_hex"`
	WASMBase64 string `json:"wasm_base64"`
	Rulepacks map[string]string `json:"rulepacks"`
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr, os.Getenv))
}

func run(args []string, stdout, stderr io.Writer, getenv func(string) string) int {
	if len(args) >= 1 && args[0] == "export" {
		if len(args) != 5 {
			fmt.Fprintln(stderr, "usage: bundle export <region> <rulepack-dir> <wasm> <output>")
			return 1
		}
		if err := exportRegionalBundle(args[1], args[2], args[3], args[4], stdout, getenv); err != nil {
			fmt.Fprintf(stderr, "bundle export failed: %v\n", err)
			return 1
		}
		return 0
	}

	if len(args) >= 1 && args[0] == "web" {
		if len(args) != 2 {
			fmt.Fprintln(stderr, "usage: bundle web <rulepack.yaml>")
			return 1
		}
		if err := writeWebRulepack(args[1], stdout); err != nil {
			fmt.Fprintln(stderr, err)
			return 1
		}
		return 0
	}

	if len(args) >= 1 && args[0] == "verify" {
		if len(args) != 3 {
			fmt.Fprintln(stderr, "usage: bundle verify <manifest.json> <public-key.pem>")
			return 1
		}
		if err := verifyBundle(args[1], args[2]); err != nil {
			fmt.Fprintf(stderr, "bundle verify failed: %v\n", err)
			return 1
		}
		fmt.Fprintln(stdout, "bundle verify: OK")
		return 0
	}

	opts, err := parseSignOptions(args, getenv)
	if err != nil {
		fmt.Fprintf(stderr, "bundle: %v\n", err)
		return 1
	}
	manifest, err := buildSignedManifest(opts)
	if err != nil {
		fmt.Fprintf(stderr, "bundle: %v\n", err)
		return 1
	}
	out, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		fmt.Fprintf(stderr, "bundle: marshal manifest: %v\n", err)
		return 1
	}
	fmt.Fprintln(stdout, string(out))
	return 0
}

func writeWebRulepack(rulepackPath string, stdout io.Writer) error {
	doc, err := rpfile.Load(rulepackPath)
	if err != nil {
		return err
	}
	if problems := rpfile.Lint(doc); len(problems) != 0 {
		return fmt.Errorf("%s: %v", rulepackPath, problems)
	}
	if _, dateErr := time.Parse(time.DateOnly, doc.ReviewDue); dateErr != nil {
		return fmt.Errorf("%s: web rulepack needs a valid review_due date", rulepackPath)
	}
	return json.NewEncoder(stdout).Encode(struct {
		Rulepack  engine.Rulepack `json:"rulepack"`
		ReviewDue string          `json:"review_due"`
	}{Rulepack: doc.Rulepack, ReviewDue: doc.ReviewDue})
}

func parseSignOptions(args []string, getenv func(string) string) (signOptions, error) {
	fs := flag.NewFlagSet("bundle", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	keyFlag := fs.String("key", "", "path to a PEM ECDSA P-256 signing private key")
	kidFlag := fs.String("kid", "", "key identifier recorded in the bundle manifest")
	ephemeralFlag := fs.Bool("ephemeral", false, "generate an ephemeral signing key (dev/test only)")
	if err := fs.Parse(args); err != nil {
		return signOptions{}, err
	}

	opts := signOptions{
		KeySource: strings.TrimSpace(*keyFlag),
		KID:       strings.TrimSpace(*kidFlag),
		Ephemeral: *ephemeralFlag,
		Target:    "./rulepacks",
	}
	if fs.NArg() > 1 {
		return signOptions{}, fmt.Errorf("unexpected arguments: %s", strings.Join(fs.Args()[1:], " "))
	}
	if fs.NArg() == 1 {
		opts.Target = fs.Arg(0)
	}
	if opts.KeySource == "" {
		opts.KeySource = strings.TrimSpace(getenv(envBundleKey))
	}
	if opts.KID == "" {
		opts.KID = strings.TrimSpace(getenv(envBundleKID))
	}
	ephemeralSet := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "ephemeral" {
			ephemeralSet = true
		}
	})
	if !ephemeralSet {
		opts.Ephemeral = truthy(getenv(envBundleEphemeral))
	}
	if opts.KeySource != "" && opts.Ephemeral {
		return signOptions{}, fmt.Errorf("specify either a signing key or -ephemeral, not both")
	}
	if opts.KeySource == "" && !opts.Ephemeral {
		return signOptions{}, fmt.Errorf("signing key required: pass -key or set %s (use -ephemeral only for local dev/test)", envBundleKey)
	}
	if opts.KeySource != "" && opts.KID == "" {
		return signOptions{}, fmt.Errorf("kid required: pass -kid or set %s", envBundleKID)
	}
	if opts.Ephemeral && opts.KID == "" {
		opts.KID = ephemeralKID
	}
	return opts, nil
}

func truthy(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

func buildSignedManifest(opts signOptions) (bundleManifest, error) {
	files, err := rpfile.FindRulepacks(opts.Target)
	if err != nil {
		return bundleManifest{}, err
	}
	sort.Strings(files)

	entries := make(map[string]string, len(files))
	rulepacks := make([]engine.Rulepack, 0, len(files))
	for _, f := range files {
		entry, err := manifestEntryPath(f)
		if err != nil {
			return bundleManifest{}, err
		}
		raw, err := os.ReadFile(f)
		if err != nil {
			return bundleManifest{}, fmt.Errorf("read %s: %w", f, err)
		}
		sum := sha256.Sum256(raw)
		entries[entry] = hex.EncodeToString(sum[:])
		doc, err := rpfile.Load(f)
		if err != nil {
			// A rulepack that cannot be parsed must not silently drop
			// out of the bundle while its entry digest stays signed.
			return bundleManifest{}, fmt.Errorf("load %s: %w", f, err)
		}
		rulepacks = append(rulepacks, doc.Rulepack)
	}
	sortRulepacks(rulepacks)

	key, err := signingKey(opts)
	if err != nil {
		return bundleManifest{}, err
	}
	pubDER, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		return bundleManifest{}, fmt.Errorf("marshal public key: %w", err)
	}
	pubPEM := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: pubDER})
	if len(pubPEM) == 0 {
		return bundleManifest{}, fmt.Errorf("encode public key PEM")
	}

	manifest := bundleManifest{
		Entries:   entries,
		Rulepacks: rulepacks,
		PublicKey: string(pubPEM),
		KID:       opts.KID,
	}
	payload, err := canonicalSignedPayload(&manifest)
	if err != nil {
		return bundleManifest{}, err
	}
	digest := sha256.Sum256(payload)
	sig, err := ecdsa.SignASN1(rand.Reader, key, digest[:])
	if err != nil {
		return bundleManifest{}, fmt.Errorf("sign: %w", err)
	}
	manifest.Signature = hex.EncodeToString(sig)
	return manifest, nil
}

// signedManifestContent is the canonical payload bound by the ECDSA signature.
// Field order is part of the encoding and must stay aligned with the web verifier:
// entries, kid, public_key_pem, rulepacks. encoding/json sorts the entries map keys.
type signedManifestContent struct {
	Entries   map[string]string `json:"entries"`
	KID       string            `json:"kid"`
	PublicKey string            `json:"public_key_pem"`
	Rulepacks []engine.Rulepack `json:"rulepacks"`
}

func canonicalSignedPayload(m *bundleManifest) ([]byte, error) {
	rulepacks := append([]engine.Rulepack(nil), m.Rulepacks...)
	sortRulepacks(rulepacks)
	payload, err := json.Marshal(signedManifestContent{
		Entries:   m.Entries,
		KID:       m.KID,
		PublicKey: m.PublicKey,
		Rulepacks: rulepacks,
	})
	if err != nil {
		return nil, fmt.Errorf("marshal signed manifest content: %w", err)
	}
	return payload, nil
}

func signingKey(opts signOptions) (*ecdsa.PrivateKey, error) {
	if opts.Ephemeral {
		key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			return nil, fmt.Errorf("generate ephemeral key: %w", err)
		}
		return key, nil
	}
	return loadSigningKey(opts.KeySource)
}

func loadSigningKey(source string) (*ecdsa.PrivateKey, error) {
	pemBytes, err := readKeyMaterial(source)
	if err != nil {
		return nil, err
	}
	block, _ := pem.Decode(pemBytes)
	if block == nil {
		return nil, fmt.Errorf("invalid PEM private key")
	}
	if key, err := x509.ParseECPrivateKey(block.Bytes); err == nil {
		if err := requireP256(key.Curve); err != nil {
			return nil, err
		}
		return key, nil
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("parse private key: %w", err)
	}
	key, ok := parsed.(*ecdsa.PrivateKey)
	if !ok {
		return nil, fmt.Errorf("private key is not ECDSA")
	}
	if err := requireP256(key.Curve); err != nil {
		return nil, err
	}
	return key, nil
}

func requireP256(curve elliptic.Curve) error {
	if curve != elliptic.P256() {
		return fmt.Errorf("key must use ECDSA P-256")
	}
	return nil
}

func readKeyMaterial(source string) ([]byte, error) {
	trimmed := strings.TrimSpace(source)
	if strings.Contains(trimmed, "-----BEGIN ") {
		return []byte(trimmed), nil
	}
	raw, err := os.ReadFile(trimmed)
	if err != nil {
		return nil, fmt.Errorf("read signing key: %w", err)
	}
	return raw, nil
}

func sortRulepacks(rulepacks []engine.Rulepack) {
	sort.Slice(rulepacks, func(i, j int) bool {
		if rulepacks[i].ID != rulepacks[j].ID {
			return rulepacks[i].ID < rulepacks[j].ID
		}
		return rulepacks[i].Version < rulepacks[j].Version
	})
}

func manifestEntryPath(file string) (string, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return "", err
	}
	absFile, err := filepath.Abs(file)
	if err != nil {
		return "", err
	}
	rel, err := filepath.Rel(cwd, absFile)
	if err != nil {
		return "", err
	}
	entry := filepath.ToSlash(rel)
	if err := validateEntryPath(entry); err != nil {
		return "", fmt.Errorf("rulepack %s: %w", file, err)
	}
	if _, err := resolveContained(".", entry); err != nil {
		return "", fmt.Errorf("rulepack %s: %w", file, err)
	}
	return entry, nil
}

func verifyBundle(manifestPath, pubKeyPath string) error {
	raw, err := os.ReadFile(manifestPath)
	if err != nil {
		return err
	}
	var m bundleManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return err
	}
	pubPEM, err := os.ReadFile(pubKeyPath)
	if err != nil {
		return err
	}
	block, _ := pem.Decode(pubPEM)
	if block == nil {
		return fmt.Errorf("invalid PEM public key")
	}
	pubAny, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return err
	}
	pub, ok := pubAny.(*ecdsa.PublicKey)
	if !ok {
		return fmt.Errorf("not an ECDSA public key")
	}
	if err := requireP256(pub.Curve); err != nil {
		return err
	}
	if err := checkManifestConsistency(&m, filepath.Dir(manifestPath)); err != nil {
		return err
	}
	payload, err := canonicalSignedPayload(&m)
	if err != nil {
		return err
	}
	digest := sha256.Sum256(payload)
	sig, err := hex.DecodeString(m.Signature)
	if err != nil {
		return err
	}
	if !ecdsa.VerifyASN1(pub, digest[:], sig) {
		return fmt.Errorf("ECDSA P-256 signature verification failed")
	}
	return nil
}

// checkManifestConsistency rejects manifests whose entries and rulepacks
// diverge, and verifies every entry digest against the file on disk.
// Entry paths are resolved relative to the working directory first (how
// the bundle was built) and then relative to the manifest's directory.
// Absolute paths, ".." traversal, and any path that escapes the bundle
// root are rejected before any file is read.
func checkManifestConsistency(m *bundleManifest, manifestDir string) error {
	if len(m.Entries) == 0 {
		return fmt.Errorf("bundle manifest has no entries")
	}
	if len(m.Entries) != len(m.Rulepacks) {
		return fmt.Errorf("entries (%d) and rulepacks (%d) diverge", len(m.Entries), len(m.Rulepacks))
	}
	seen := map[string]bool{}
	for _, rp := range m.Rulepacks {
		if rp.ID == "" {
			return fmt.Errorf("rulepack with empty id in bundle manifest")
		}
		pair := rp.ID + "\x00" + rp.Version
		if seen[pair] {
			return fmt.Errorf("duplicate rulepack id %q version %q in bundle manifest", rp.ID, rp.Version)
		}
		seen[pair] = true
	}
	paths := make([]string, 0, len(m.Entries))
	for path := range m.Entries {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	for _, entry := range paths {
		expected := strings.ToLower(m.Entries[entry])
		if len(expected) != 64 {
			return fmt.Errorf("entry %s: digest is not a SHA-256 hex string", entry)
		}
		if _, err := hex.DecodeString(expected); err != nil {
			return fmt.Errorf("entry %s: digest is not valid hex: %w", entry, err)
		}
		raw, err := readManifestEntry(entry, manifestDir)
		if err != nil {
			return err
		}
		sum := sha256.Sum256(raw)
		if actual := hex.EncodeToString(sum[:]); actual != expected {
			return fmt.Errorf("entry %s: digest mismatch (manifest %s, disk %s)", entry, expected, actual)
		}
	}
	return nil
}

func readManifestEntry(entry, manifestDir string) ([]byte, error) {
	if err := validateEntryPath(entry); err != nil {
		return nil, fmt.Errorf("entry %s: %w", entry, err)
	}
	roots := []string{"."}
	if manifestDir != "" && manifestDir != "." {
		roots = append(roots, manifestDir)
	}
	var lastErr error
	for _, root := range roots {
		resolved, err := resolveContained(root, entry)
		if err != nil {
			lastErr = err
			continue
		}
		raw, err := os.ReadFile(resolved)
		if err == nil {
			return raw, nil
		}
		lastErr = err
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("file not found")
	}
	return nil, fmt.Errorf("entry %s: cannot read file on disk: %w", entry, lastErr)
}

func validateEntryPath(entry string) error {
	if strings.TrimSpace(entry) == "" {
		return fmt.Errorf("path is empty")
	}
	if filepath.IsAbs(entry) || path.IsAbs(entry) || strings.HasPrefix(entry, "/") || strings.HasPrefix(entry, `\`) {
		return fmt.Errorf("absolute paths are not allowed")
	}
	if len(entry) >= 2 && entry[1] == ':' {
		return fmt.Errorf("absolute paths are not allowed")
	}
	normalized := strings.ReplaceAll(entry, `\`, "/")
	for _, part := range strings.Split(normalized, "/") {
		if part == ".." {
			return fmt.Errorf("path traversal is not allowed")
		}
	}
	cleaned := path.Clean(normalized)
	if cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return fmt.Errorf("path traversal is not allowed")
	}
	return nil
}

func resolveContained(root, entry string) (string, error) {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	joined := filepath.Join(absRoot, filepath.FromSlash(entry))
	absJoined, err := filepath.Abs(joined)
	if err != nil {
		return "", err
	}
	if err := ensureInside(absRoot, absJoined, entry); err != nil {
		return "", err
	}
	if resolved, err := filepath.EvalSymlinks(absJoined); err == nil {
		rootResolved, rootErr := filepath.EvalSymlinks(absRoot)
		if rootErr != nil {
			rootResolved = absRoot
		}
		if err := ensureInside(rootResolved, resolved, entry); err != nil {
			return "", err
		}
		return resolved, nil
	}
	return absJoined, nil
}

func ensureInside(root, candidate, entry string) error {
	rel, err := filepath.Rel(root, candidate)
	if err != nil {
		return fmt.Errorf("path escapes bundle root")
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) || filepath.IsAbs(rel) {
		return fmt.Errorf("entry %s: path escapes bundle root", entry)
	}
	return nil
}

func exportRegionalBundle(region, rulepackDir, wasmPath, outputPath string, stdout io.Writer, getenv func(string) string) error {
	if strings.TrimSpace(region) == "" { return fmt.Errorf("region is required") }
	keyPath := getenv("KENRI_BUNDLE_PRIVATE_KEY")
	if keyPath == "" { return fmt.Errorf("KENRI_BUNDLE_PRIVATE_KEY must point to the trusted ECDSA P-256 private key PEM") }
	keyPEM, err := os.ReadFile(keyPath)
	if err != nil { return fmt.Errorf("read signing key: %w", err) }
	block, _ := pem.Decode(keyPEM)
	if block == nil { return fmt.Errorf("invalid private key PEM") }
	var key *ecdsa.PrivateKey
	if parsed, parseErr := x509.ParsePKCS8PrivateKey(block.Bytes); parseErr == nil { key, _ = parsed.(*ecdsa.PrivateKey)
	} else if parsed, parseErr := x509.ParseECPrivateKey(block.Bytes); parseErr == nil { key = parsed }
	if key == nil || key.Curve != elliptic.P256() { return fmt.Errorf("signing key must be an ECDSA P-256 private key") }
	wasm, err := os.ReadFile(wasmPath)
	if err != nil { return fmt.Errorf("read WASM: %w", err) }
	files, err := rpfile.FindRulepacks(rulepackDir)
	if err != nil { return err }
	if len(files) == 0 {
		return fmt.Errorf("no rulepacks found for regional bundle")
	}
	sort.Strings(files)
	payload := regionalBundlePayload{Region: region, CreatedAt: time.Now().UTC().Format(time.RFC3339)}
	wasmDigest := sha256.Sum256(wasm)
	payload.WASMSHA256 = hex.EncodeToString(wasmDigest[:])
	rulepacks := make(map[string]string, len(files))
	for _, path := range files {
		doc, err := rpfile.Load(path)
		if err != nil { return fmt.Errorf("load %s: %w", path, err) }
		if problems := rpfile.Lint(doc); len(problems) != 0 { return fmt.Errorf("%s: %v", path, problems) }
		if _, err := time.Parse(time.DateOnly, doc.ReviewDue); err != nil { return fmt.Errorf("%s: invalid review_due date", path) }
		slug := filepath.Base(filepath.Dir(path))
		if !validSlug(slug) { return fmt.Errorf("invalid rulepack directory slug %q", slug) }
		if _, exists := rulepacks[slug]; exists { return fmt.Errorf("duplicate rulepack slug %q", slug) }
		raw, err := json.Marshal(doc.Rulepack)
		if err != nil { return err }
		sum := sha256.Sum256(raw)
		payload.Rulepacks = append(payload.Rulepacks, regionalBundleEntry{Slug: slug, ReviewDue: doc.ReviewDue, SHA256: hex.EncodeToString(sum[:])})
		rulepacks[slug] = string(raw)
	}
	payloadBytes, err := json.Marshal(payload)
	if err != nil { return err }
	digest := sha256.Sum256(payloadBytes)
	signature, err := ecdsa.SignASN1(rand.Reader, key, digest[:])
	if err != nil { return fmt.Errorf("sign bundle: %w", err) }
	out := regionalBundleFile{Payload: payload, Signature: hex.EncodeToString(signature), WASMBase64: base64.StdEncoding.EncodeToString(wasm), Rulepacks: rulepacks}
	encoded, err := json.MarshalIndent(out, "", "  ")
	if err != nil { return err }
	if err := os.WriteFile(outputPath, encoded, 0600); err != nil { return err }
	fmt.Fprintf(stdout, "Exported signed %s bundle with %d rulepacks to %s\n", region, len(rulepacks), outputPath)
	return nil
}
func validSlug(value string) bool {
	if value == "" { return false }
	for _, r := range value { if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '-') { return false } }
	return true
}
