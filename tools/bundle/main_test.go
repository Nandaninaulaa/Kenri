package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/SynthReaper/Kenri/packages/engine"
)

// writeBundle creates a signed bundle over two files in a temp dir and
// returns the manifest path, public key path, and the manifest struct.
func writeBundle(t *testing.T) (string, string, bundleManifest, func(*bundleManifest)) {
	t.Helper()
	dir := t.TempDir()
	entries := map[string]string{}
	for name, content := range map[string]string{
		"a.yaml": "id: in.example\n",
		"b.yaml": "id: uk.example\n",
	} {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256([]byte(content))
		entries[name] = hex.EncodeToString(sum[:])
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubDER, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	pubPEM := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: pubDER})
	m := bundleManifest{
		Entries: entries,
		Rulepacks: []engine.Rulepack{
			{ID: "in.example", Version: "0.1.0"},
			{ID: "uk.example", Version: "0.1.0"},
		},
		PublicKey: string(pubPEM),
		KID:       "test-kid",
	}
	sign := func(m *bundleManifest) {
		payload, err := canonicalSignedPayload(m)
		if err != nil {
			t.Fatal(err)
		}
		digest := sha256.Sum256(payload)
		sig, err := ecdsa.SignASN1(rand.Reader, key, digest[:])
		if err != nil {
			t.Fatal(err)
		}
		m.Signature = hex.EncodeToString(sig)
	}
	sign(&m)
	manifestPath := filepath.Join(dir, "bundle.json")
	writeManifest := func(m bundleManifest) {
		raw, err := json.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(manifestPath, raw, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writeManifest(m)
	pubPath := filepath.Join(dir, "pub.pem")
	if err := os.WriteFile(pubPath, pubPEM, 0o600); err != nil {
		t.Fatal(err)
	}
	resign := func(m *bundleManifest) { sign(m); writeManifest(*m) }
	return manifestPath, pubPath, m, resign
}

func TestVerifyBundleValid(t *testing.T) {
	manifest, pub, _, _ := writeBundle(t)
	if err := verifyBundle(manifest, pub); err != nil {
		t.Fatalf("valid bundle rejected: %v", err)
	}
}

func TestVerifyBundleRejectsTamperedDiskFile(t *testing.T) {
	manifest, pub, m, _ := writeBundle(t)
	dir := filepath.Dir(manifest)
	for path := range m.Entries {
		if strings.HasSuffix(path, "a.yaml") {
			if err := os.WriteFile(filepath.Join(dir, path), []byte("id: tampered\n"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
	err := verifyBundle(manifest, pub)
	if err == nil || !strings.Contains(err.Error(), "digest mismatch") {
		t.Fatalf("expected digest mismatch, got %v", err)
	}
}

func TestVerifyBundleRejectsDivergence(t *testing.T) {
	manifest, pub, m, resign := writeBundle(t)
	m.Rulepacks = m.Rulepacks[:1] // entries still has 2, signature still valid
	resign(&m)
	err := verifyBundle(manifest, pub)
	if err == nil || !strings.Contains(err.Error(), "diverge") {
		t.Fatalf("expected divergence error, got %v", err)
	}
}

func TestVerifyBundleRejectsTamperedRulepacks(t *testing.T) {
	manifest, pub, m, _ := writeBundle(t)
	m.Rulepacks[0].Version = "9.9.9"
	raw, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(manifest, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	err = verifyBundle(manifest, pub)
	if err == nil || !strings.Contains(err.Error(), "signature verification failed") {
		t.Fatalf("expected signature failure after rulepack tamper, got %v", err)
	}
}

func TestVerifyBundleRejectsTamperedKID(t *testing.T) {
	manifest, pub, m, _ := writeBundle(t)
	m.KID = "attacker-kid"
	raw, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(manifest, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	err = verifyBundle(manifest, pub)
	if err == nil || !strings.Contains(err.Error(), "signature verification failed") {
		t.Fatalf("expected signature failure after kid tamper, got %v", err)
	}
}

func TestVerifyBundleRejectsTamperedPublicKey(t *testing.T) {
	manifest, pub, m, _ := writeBundle(t)
	m.PublicKey = "-----BEGIN PUBLIC KEY-----\nattacker\n-----END PUBLIC KEY-----\n"
	raw, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(manifest, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	err = verifyBundle(manifest, pub)
	if err == nil || !strings.Contains(err.Error(), "signature verification failed") {
		t.Fatalf("expected signature failure after public_key tamper, got %v", err)
	}
}

func TestVerifyBundleRejectsNonP256Key(t *testing.T) {
	manifest, _, _, _ := writeBundle(t)
	dir := filepath.Dir(manifest)
	p384, err := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubDER, err := x509.MarshalPKIXPublicKey(&p384.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	pubPath := filepath.Join(dir, "p384.pem")
	if err := os.WriteFile(pubPath, pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: pubDER}), 0o600); err != nil {
		t.Fatal(err)
	}
	err = verifyBundle(manifest, pubPath)
	if err == nil || !strings.Contains(err.Error(), "P-256") {
		t.Fatalf("expected P-256 rejection, got %v", err)
	}
}

func TestVerifyBundleRejectsDuplicateIDVersion(t *testing.T) {
	manifest, pub, m, resign := writeBundle(t)
	m.Rulepacks[1] = engine.Rulepack{ID: m.Rulepacks[0].ID, Version: m.Rulepacks[0].Version}
	resign(&m)
	err := verifyBundle(manifest, pub)
	if err == nil || !strings.Contains(err.Error(), "duplicate rulepack") {
		t.Fatalf("expected duplicate (id, version) rejection, got %v", err)
	}
}

func TestVerifyBundleAcceptsMultiVersionSameID(t *testing.T) {
	dir := t.TempDir()
	entries := map[string]string{}
	for name, content := range map[string]string{
		"v1.yaml": "id: in.example\nversion: 0.1.0\n",
		"v2.yaml": "id: in.example\nversion: 0.2.0\n",
	} {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256([]byte(content))
		entries[name] = hex.EncodeToString(sum[:])
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubDER, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	pubPEM := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: pubDER})
	m := bundleManifest{
		Entries: entries,
		Rulepacks: []engine.Rulepack{
			{ID: "in.example", Version: "0.2.0"},
			{ID: "in.example", Version: "0.1.0"},
		},
		PublicKey: string(pubPEM),
		KID:       "test-kid",
	}
	payload, err := canonicalSignedPayload(&m)
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(payload)
	sig, err := ecdsa.SignASN1(rand.Reader, key, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	m.Signature = hex.EncodeToString(sig)
	manifestPath := filepath.Join(dir, "bundle.json")
	raw, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(manifestPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	pubPath := filepath.Join(dir, "pub.pem")
	if err := os.WriteFile(pubPath, pubPEM, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := verifyBundle(manifestPath, pubPath); err != nil {
		t.Fatalf("multi-version bundle rejected: %v", err)
	}
}

func TestCanonicalSignedPayloadBindsEntriesRulepacksKIDAndPublicKey(t *testing.T) {
	_, _, m, _ := writeBundle(t)
	payload, err := canonicalSignedPayload(&m)
	if err != nil {
		t.Fatal(err)
	}
	text := string(payload)
	for _, want := range []string{`"entries":`, `"kid":"test-kid"`, `"public_key_pem":`, `"rulepacks":`, `"id":"in.example"`} {
		if !strings.Contains(text, want) {
			t.Fatalf("signed payload missing %s: %s", want, text)
		}
	}
	entriesOnly, err := json.Marshal(m.Entries)
	if err != nil {
		t.Fatal(err)
	}
	if string(payload) == string(entriesOnly) {
		t.Fatal("signed payload still covers entries only")
	}
}

func TestVerifyBundleRejectsBadSignature(t *testing.T) {
	manifest, pub, m, _ := writeBundle(t)
	dir := filepath.Dir(manifest)
	// Change a digest to another well-formed one without re-signing:
	// disk check fires first for that entry, so also update the file to
	// isolate the signature failure.
	for path := range m.Entries {
		if strings.HasSuffix(path, "a.yaml") {
			content := []byte("id: in.example.v2\n")
			if err := os.WriteFile(filepath.Join(dir, path), content, 0o600); err != nil {
				t.Fatal(err)
			}
			sum := sha256.Sum256(content)
			m.Entries[path] = hex.EncodeToString(sum[:])
		}
	}
	raw, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(manifest, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	err = verifyBundle(manifest, pub)
	if err == nil || !strings.Contains(err.Error(), "signature verification failed") {
		t.Fatalf("expected signature failure, got %v", err)
	}
}

func TestSortRulepacksDeterministic(t *testing.T) {
	rulepacks := []engine.Rulepack{
		{ID: "uk.example", Version: "0.2.0"},
		{ID: "in.example", Version: "0.2.0"},
		{ID: "in.example", Version: "0.1.0"},
		{ID: "ca.example", Version: "1.0.0"},
	}
	sortRulepacks(rulepacks)
	got := make([]string, len(rulepacks))
	for i, rp := range rulepacks {
		got[i] = rp.ID + "@" + rp.Version
	}
	want := []string{"ca.example@1.0.0", "in.example@0.1.0", "in.example@0.2.0", "uk.example@0.2.0"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("sorted rulepacks = %v, want %v", got, want)
	}
}

func TestBuildSignedManifestSortsRulepacksAndRecordsKID(t *testing.T) {
	dir := t.TempDir()
	writeSampleRulepack(t, dir, "z.yaml", "uk.example", "0.1.0")
	writeSampleRulepack(t, dir, "a.yaml", "in.example", "0.1.0")
	keyPath, _ := writePKCS8Key(t, dir)

	chdir(t, dir)
	manifest, err := buildSignedManifest(signOptions{
		KeySource: keyPath,
		KID:       "publisher-2026",
		Target:    ".",
	})
	if err != nil {
		t.Fatal(err)
	}
	if manifest.KID != "publisher-2026" {
		t.Fatalf("kid = %q, want publisher-2026", manifest.KID)
	}
	if len(manifest.Rulepacks) != 2 {
		t.Fatalf("rulepacks = %d, want 2", len(manifest.Rulepacks))
	}
	if manifest.Rulepacks[0].ID != "in.example" || manifest.Rulepacks[1].ID != "uk.example" {
		t.Fatalf("rulepacks not sorted by id: %#v", manifest.Rulepacks)
	}
	if _, ok := manifest.Entries["a.yaml"]; !ok {
		t.Fatalf("expected relative entry a.yaml, got %#v", manifest.Entries)
	}
}

func TestParseSignOptionsRequiresKeyByDefault(t *testing.T) {
	_, err := parseSignOptions(nil, func(string) string { return "" })
	if err == nil || !strings.Contains(err.Error(), "signing key required") {
		t.Fatalf("expected missing key error, got %v", err)
	}
}

func TestParseSignOptionsLoadsKeyAndKIDFromFlags(t *testing.T) {
	opts, err := parseSignOptions([]string{"-key", "signing.pem", "-kid", "flag-kid", "./rulepacks"}, func(string) string { return "" })
	if err != nil {
		t.Fatal(err)
	}
	if opts.KeySource != "signing.pem" || opts.KID != "flag-kid" || opts.Target != "./rulepacks" || opts.Ephemeral {
		t.Fatalf("unexpected options: %#v", opts)
	}
}

func TestParseSignOptionsLoadsKeyAndKIDFromEnv(t *testing.T) {
	env := map[string]string{
		envBundleKey: "env-signing.pem",
		envBundleKID: "env-kid",
	}
	opts, err := parseSignOptions(nil, func(k string) string { return env[k] })
	if err != nil {
		t.Fatal(err)
	}
	if opts.KeySource != "env-signing.pem" || opts.KID != "env-kid" {
		t.Fatalf("unexpected options: %#v", opts)
	}
}

func TestParseSignOptionsEphemeralMode(t *testing.T) {
	opts, err := parseSignOptions([]string{"-ephemeral"}, func(string) string { return "" })
	if err != nil {
		t.Fatal(err)
	}
	if !opts.Ephemeral || opts.KID != ephemeralKID {
		t.Fatalf("unexpected ephemeral options: %#v", opts)
	}

	opts, err = parseSignOptions(nil, func(k string) string {
		if k == envBundleEphemeral {
			return "true"
		}
		return ""
	})
	if err != nil {
		t.Fatal(err)
	}
	if !opts.Ephemeral {
		t.Fatal("expected env ephemeral mode")
	}
}

func TestParseSignOptionsPreservesExplicitEphemeralFalse(t *testing.T) {
	env := map[string]string{envBundleEphemeral: "true"}
	opts, err := parseSignOptions(
		[]string{"-ephemeral=false", "-key", "signing.pem", "-kid", "production"},
		func(k string) string { return env[k] },
	)
	if err != nil {
		t.Fatal(err)
	}
	if opts.Ephemeral {
		t.Fatal("explicit -ephemeral=false was overridden by KENRI_BUNDLE_EPHEMERAL")
	}
	if opts.KeySource != "signing.pem" || opts.KID != "production" {
		t.Fatalf("unexpected options: %#v", opts)
	}
}

func TestParseSignOptionsRejectsKeyAndEphemeralTogether(t *testing.T) {
	_, err := parseSignOptions([]string{"-key", "signing.pem", "-kid", "k", "-ephemeral"}, func(string) string { return "" })
	if err == nil || !strings.Contains(err.Error(), "not both") {
		t.Fatalf("expected conflict error, got %v", err)
	}
}

func TestParseSignOptionsRequiresKIDWithPersistentKey(t *testing.T) {
	_, err := parseSignOptions([]string{"-key", "signing.pem"}, func(string) string { return "" })
	if err == nil || !strings.Contains(err.Error(), "kid required") {
		t.Fatalf("expected kid error, got %v", err)
	}
}

func TestLoadSigningKeyPKCS8AndSEC1(t *testing.T) {
	dir := t.TempDir()
	pkcs8Path, key := writePKCS8Key(t, dir)
	loaded, err := loadSigningKey(pkcs8Path)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.D.Cmp(key.D) != 0 {
		t.Fatal("PKCS#8 key mismatch")
	}

	sec1Path := filepath.Join(dir, "sec1.pem")
	der, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sec1Path, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: der}), 0o600); err != nil {
		t.Fatal(err)
	}
	loaded, err = loadSigningKey(sec1Path)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.D.Cmp(key.D) != 0 {
		t.Fatal("SEC1 key mismatch")
	}
}

func TestLoadSigningKeyFromPEMEnvMaterial(t *testing.T) {
	dir := t.TempDir()
	_, key := writePKCS8Key(t, dir)
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	pemText := string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}))
	loaded, err := loadSigningKey(pemText)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.D.Cmp(key.D) != 0 {
		t.Fatal("PEM env key mismatch")
	}
}

func TestLoadSigningKeyRejectsInvalidMaterial(t *testing.T) {
	dir := t.TempDir()
	if _, err := loadSigningKey(filepath.Join(dir, "missing.pem")); err == nil {
		t.Fatal("expected missing key error")
	}

	badPath := filepath.Join(dir, "bad.pem")
	if err := os.WriteFile(badPath, []byte("not a pem"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadSigningKey(badPath); err == nil || !strings.Contains(err.Error(), "invalid PEM") {
		t.Fatalf("expected invalid PEM error, got %v", err)
	}

	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	rsaDER, err := x509.MarshalPKCS8PrivateKey(rsaKey)
	if err != nil {
		t.Fatal(err)
	}
	rsaPath := filepath.Join(dir, "rsa.pem")
	if err := os.WriteFile(rsaPath, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: rsaDER}), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadSigningKey(rsaPath); err == nil || !strings.Contains(err.Error(), "not ECDSA") {
		t.Fatalf("expected non-ECDSA error, got %v", err)
	}

	p384, err := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	p384DER, err := x509.MarshalPKCS8PrivateKey(p384)
	if err != nil {
		t.Fatal(err)
	}
	p384Path := filepath.Join(dir, "p384.pem")
	if err := os.WriteFile(p384Path, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: p384DER}), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadSigningKey(p384Path); err == nil || !strings.Contains(err.Error(), "P-256") {
		t.Fatalf("expected P-256 error, got %v", err)
	}
}

func TestRunDefaultFailsWithoutKey(t *testing.T) {
	var stdout, stderr bytes.Buffer
	code := run(nil, &stdout, &stderr, func(string) string { return "" })
	if code == 0 {
		t.Fatal("expected default run to fail without a signing key")
	}
	if !strings.Contains(stderr.String(), "signing key required") {
		t.Fatalf("stderr = %q", stderr.String())
	}
}

func TestRunPersistentKeyFlagAndEnv(t *testing.T) {
	dir := t.TempDir()
	writeSampleRulepack(t, dir, "pack.yaml", "in.example", "0.1.0")
	keyPath, key := writePKCS8Key(t, dir)
	chdir(t, dir)

	var stdout, stderr bytes.Buffer
	code := run([]string{"-key", keyPath, "-kid", "flag-kid", "."}, &stdout, &stderr, func(string) string { return "" })
	if code != 0 {
		t.Fatalf("flag signing failed: %s", stderr.String())
	}
	manifest := decodeManifest(t, stdout.Bytes())
	if manifest.KID != "flag-kid" {
		t.Fatalf("kid = %q", manifest.KID)
	}
	assertManifestVerifies(t, dir, manifest, key)

	stdout.Reset()
	stderr.Reset()
	env := map[string]string{envBundleKey: keyPath, envBundleKID: "env-kid"}
	code = run([]string{"."}, &stdout, &stderr, func(k string) string { return env[k] })
	if code != 0 {
		t.Fatalf("env signing failed: %s", stderr.String())
	}
	manifest = decodeManifest(t, stdout.Bytes())
	if manifest.KID != "env-kid" {
		t.Fatalf("kid = %q", manifest.KID)
	}
	assertManifestVerifies(t, dir, manifest, key)
}

func TestRunEphemeralDevMode(t *testing.T) {
	dir := t.TempDir()
	writeSampleRulepack(t, dir, "pack.yaml", "in.example", "0.1.0")
	chdir(t, dir)

	var stdout, stderr bytes.Buffer
	code := run([]string{"-ephemeral", "."}, &stdout, &stderr, func(string) string { return "" })
	if code != 0 {
		t.Fatalf("ephemeral signing failed: %s", stderr.String())
	}
	manifest := decodeManifest(t, stdout.Bytes())
	if manifest.KID != ephemeralKID {
		t.Fatalf("kid = %q, want %q", manifest.KID, ephemeralKID)
	}
	if manifest.PublicKey == "" || manifest.Signature == "" {
		t.Fatal("ephemeral manifest missing signature material")
	}
}

func TestCheckManifestConsistencyRejectsAbsoluteAndTraversalPaths(t *testing.T) {
	dir := t.TempDir()
	content := []byte("id: in.example\n")
	if err := os.WriteFile(filepath.Join(dir, "a.yaml"), content, 0o600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(content)
	digest := hex.EncodeToString(sum[:])

	cases := []string{
		filepath.Join(dir, "a.yaml"),
		"/etc/passwd",
		"../a.yaml",
		"nested/../../a.yaml",
		"..\\a.yaml",
	}
	for _, entry := range cases {
		m := bundleManifest{
			Entries:   map[string]string{entry: digest},
			Rulepacks: []engine.Rulepack{{ID: "in.example", Version: "0.1.0"}},
		}
		err := checkManifestConsistency(&m, dir)
		if err == nil {
			t.Fatalf("expected rejection for entry %q", entry)
		}
		if !strings.Contains(err.Error(), "absolute") && !strings.Contains(err.Error(), "traversal") && !strings.Contains(err.Error(), "escapes") {
			t.Fatalf("entry %q: unexpected error %v", entry, err)
		}
	}
}

func TestBuildSignedManifestRejectsEscapingSymlink(t *testing.T) {
	dir := t.TempDir()
	outside := t.TempDir()
	writeSampleRulepack(t, outside, "secret.yaml", "outside.example", "0.1.0")
	if err := os.Mkdir(filepath.Join(dir, "rulepacks"), 0o700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "rulepacks", "link.yaml")
	if err := os.Symlink(filepath.Join(outside, "secret.yaml"), link); err != nil {
		t.Skip("symlinks not supported")
	}
	keyPath, _ := writePKCS8Key(t, dir)
	chdir(t, dir)

	_, err := buildSignedManifest(signOptions{
		KeySource: keyPath,
		KID:       "test-kid",
		Target:    "rulepacks",
	})
	if err == nil || !strings.Contains(err.Error(), "escapes") {
		t.Fatalf("expected escaping symlink rejection before signing, got %v", err)
	}
}

func TestBuildSignedManifestAcceptsInternalSymlink(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "rulepacks"), 0o700); err != nil {
		t.Fatal(err)
	}
	writeSampleRulepack(t, filepath.Join(dir, "rulepacks"), "real.yaml", "in.example", "0.1.0")
	link := filepath.Join(dir, "rulepacks", "link.yaml")
	if err := os.Symlink("real.yaml", link); err != nil {
		t.Skip("symlinks not supported")
	}
	keyPath, _ := writePKCS8Key(t, dir)
	chdir(t, dir)

	manifest, err := buildSignedManifest(signOptions{
		KeySource: keyPath,
		KID:       "test-kid",
		Target:    "rulepacks",
	})
	if err != nil {
		t.Fatalf("internal symlink rejected: %v", err)
	}
	if _, ok := manifest.Entries["rulepacks/link.yaml"]; !ok {
		t.Fatalf("expected signed internal symlink entry, got %#v", manifest.Entries)
	}
}

func TestReadManifestEntryRejectsEscapeViaSymlink(t *testing.T) {
	dir := t.TempDir()
	outside := t.TempDir()
	secret := filepath.Join(outside, "secret.yaml")
	if err := os.WriteFile(secret, []byte("secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link.yaml")
	if err := os.Symlink(secret, link); err != nil {
		t.Skip("symlinks not supported")
	}
	_, err := readManifestEntry("link.yaml", dir)
	if err == nil || !strings.Contains(err.Error(), "escapes") {
		t.Fatalf("expected symlink escape rejection, got %v", err)
	}
}

func TestValidateEntryPath(t *testing.T) {
	if err := validateEntryPath("rulepacks/in/example/0.1.0.yaml"); err != nil {
		t.Fatalf("safe relative path rejected: %v", err)
	}
	for _, entry := range []string{"", "/abs.yaml", "../x.yaml", "foo/../../x.yaml", `C:\windows\x.yaml`} {
		if err := validateEntryPath(entry); err == nil {
			t.Fatalf("expected rejection for %q", entry)
		}
	}
}

func writeSampleRulepack(t *testing.T, dir, name, id, version string) {
	t.Helper()
	body := strings.Join([]string{
		"schema_version: 1",
		"id: " + id,
		"version: " + version,
		"status: draft",
		"jurisdiction: IN",
		"authority: Example",
		"effective:",
		"  from: 2026-04-01",
		"  to: null",
		"review_due: 2027-04-01",
		"inputs:",
		"  - id: enrolled",
		"    type: bool",
		"    ask: q.enrolled",
		"criteria:",
		"  - id: enrolled",
		"    kind: require",
		"    when: enrolled",
		"    source: notif",
		"    clause: example",
		"",
	}, "\n")
	if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func writePKCS8Key(t *testing.T, dir string) (string, *ecdsa.PrivateKey) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "signing.pem")
	if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), 0o600); err != nil {
		t.Fatal(err)
	}
	return path, key
}

func chdir(t *testing.T, dir string) {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(dir); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(wd); err != nil {
			t.Errorf("restore cwd: %v", err)
		}
	})
}

func decodeManifest(t *testing.T, raw []byte) bundleManifest {
	t.Helper()
	var m bundleManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("decode manifest: %v\n%s", err, raw)
	}
	return m
}

func assertManifestVerifies(t *testing.T, dir string, m bundleManifest, key *ecdsa.PrivateKey) {
	t.Helper()
	manifestPath := filepath.Join(dir, "bundle.json")
	raw, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(manifestPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	pubDER, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	pubPath := filepath.Join(dir, "pub.pem")
	if err := os.WriteFile(pubPath, pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: pubDER}), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := verifyBundle(manifestPath, pubPath); err != nil {
		t.Fatalf("signed manifest failed verification: %v", err)
	}
}
