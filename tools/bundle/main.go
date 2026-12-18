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
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/SynthReaper/Kenri/packages/engine"
	"github.com/SynthReaper/Kenri/packages/engine/rpfile"
)

type bundleManifest struct {
	Entries map[string]string `json:"entries"`
	Rulepacks []engine.Rulepack `json:"rulepacks"`
	Signature string `json:"signature_hex"`
	PublicKey string `json:"public_key_pem,omitempty"`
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
	if len(os.Args) == 3 && os.Args[1] == "web" {
		doc, err := rpfile.Load(os.Args[2])
		if err == nil {
			if problems := rpfile.Lint(doc); len(problems) != 0 { err = fmt.Errorf("%s: %v", os.Args[2], problems)
			} else if _, dateErr := time.Parse(time.DateOnly, doc.ReviewDue); dateErr != nil { err = fmt.Errorf("%s: web rulepack needs a valid review_due date", os.Args[2])
			} else { err = json.NewEncoder(os.Stdout).Encode(struct { Rulepack engine.Rulepack `json:"rulepack"`; ReviewDue string `json:"review_due"` }{Rulepack: doc.Rulepack, ReviewDue: doc.ReviewDue}) }
		}
		if err != nil { fmt.Fprintln(os.Stderr, err); os.Exit(1) }
		return
	}
	if len(os.Args) == 6 && os.Args[1] == "export" {
		if err := exportRegionalBundle(os.Args[2], os.Args[3], os.Args[4], os.Args[5]); err != nil { fmt.Fprintf(os.Stderr, "bundle export failed: %v\n", err); os.Exit(1) }
		return
	}
	if len(os.Args) >= 4 && os.Args[1] == "verify" {
		if err := verifyBundle(os.Args[2], os.Args[3]); err != nil { fmt.Fprintf(os.Stderr, "bundle verify failed: %v\n", err); os.Exit(1) }
		fmt.Println("bundle verify: OK")
		return
	}
	target := "./rulepacks"
	if len(os.Args) > 1 { target = os.Args[1] }
	files, err := rpfile.FindRulepacks(target)
	if err != nil { fmt.Fprintf(os.Stderr, "bundle: %v\n", err); os.Exit(1) }
	entries := make(map[string]string, len(files))
	rulepacks := make([]engine.Rulepack, 0, len(files))
	for _, f := range files {
		raw, err := os.ReadFile(f)
		if err != nil { fmt.Fprintf(os.Stderr, "read %s: %v\n", f, err); os.Exit(1) }
		sum := sha256.Sum256(raw)
		entries[f] = hex.EncodeToString(sum[:])
		if doc, err := rpfile.Load(f); err == nil { rulepacks = append(rulepacks, doc.Rulepack) }
	}
	payload, _ := json.Marshal(entries)
	digest := sha256.Sum256(payload)
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	sig, err := ecdsa.SignASN1(rand.Reader, key, digest[:])
	if err != nil { fmt.Fprintf(os.Stderr, "sign: %v\n", err); os.Exit(1) }
	pubDER, _ := x509.MarshalPKIXPublicKey(&key.PublicKey)
	pubPEM := string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: pubDER}))
	out, _ := json.MarshalIndent(bundleManifest{Entries: entries, Rulepacks: rulepacks, Signature: hex.EncodeToString(sig), PublicKey: pubPEM}, "", "  ")
	fmt.Println(string(out))
}

func exportRegionalBundle(region, rulepackDir, wasmPath, outputPath string) error {
	if strings.TrimSpace(region) == "" { return fmt.Errorf("region is required") }
	keyPath := os.Getenv("KENRI_BUNDLE_PRIVATE_KEY")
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
	fmt.Printf("Exported signed %s bundle with %d rulepacks to %s\n", region, len(rulepacks), outputPath)
	return nil
}
func validSlug(value string) bool {
	if value == "" { return false }
	for _, r := range value { if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '-') { return false } }
	return true
}
func verifyBundle(manifestPath, pubKeyPath string) error {
	raw, err := os.ReadFile(manifestPath)
	if err != nil { return err }
	var m bundleManifest
	if err := json.Unmarshal(raw, &m); err != nil { return err }
	pubPEM, err := os.ReadFile(pubKeyPath)
	if err != nil { return err }
	block, _ := pem.Decode(pubPEM)
	if block == nil { return fmt.Errorf("invalid PEM public key") }
	pubAny, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil { return err }
	pub, ok := pubAny.(*ecdsa.PublicKey)
	if !ok { return fmt.Errorf("not an ECDSA public key") }
	payload, _ := json.Marshal(m.Entries)
	digest := sha256.Sum256(payload)
	sig, err := hex.DecodeString(m.Signature)
	if err != nil { return err }
	if !ecdsa.VerifyASN1(pub, digest[:], sig) { return fmt.Errorf("ECDSA P-256 signature verification failed") }
	return nil
}
