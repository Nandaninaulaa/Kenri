// Client-side bundle verification: real SHA-256 entry digests and ECDSA
// P-256 signature checking via WebCrypto, matching tools/bundle (Go).
//
// The Go tool signs sha256(canonical JSON of entries, kid, public_key_pem,
// and rulepacks) with ECDSA ASN.1/DER. Here we rebuild the same canonical
// payload (Go struct field order, sorted map keys, omitempty, HTML
// escaping), convert the DER signature to the raw r||s form WebCrypto
// expects, and verify against a configured public key — never a key
// that arrives inside the bundle itself.
export interface BundleManifest {
  entries: Record<string, string>;
  rulepacks: Array<{
    schema_version?: number;
    id: string;
    version?: string;
    status?: string;
    jurisdiction?: string;
    authority?: string;
    effective?: { from?: string; to?: string | null };
    inputs?: Array<{
      id: string;
      type: string;
      currency?: string;
      values?: string[];
      pii?: string;
      mutable?: boolean;
      ask?: string;
    }> | null;
    parameters?: Array<{
      id: string;
      type: string;
      currency?: string;
      values: Array<{ from: string; to?: string; value: unknown }> | null;
      source: string;
      clause: string;
    }> | null;
    derived?: Array<{ id: string; expr: string }> | null;
    criteria?: Array<{
      id: string;
      kind: string;
      when?: string;
      source: string;
      clause: string;
      reason_key?: string;
      text_key?: string;
    }> | null;
  }>;
  signature_hex: string;
  public_key_pem?: string;
  kid?: string;
}

export interface BundleVerification {
  ok: boolean;
  errors: string[];
}

const HEX_64 = /^[0-9a-f]{64}$/i;

export function isValidBundle(data: unknown): data is BundleManifest {
  if (!data || typeof data !== "object") return false;
  const b = data as BundleManifest;
  if (!b.entries || typeof b.entries !== "object" || Array.isArray(b.entries)) return false;
  const digests = Object.values(b.entries);
  if (digests.length === 0 || !digests.every((d) => typeof d === "string" && HEX_64.test(d))) return false;
  if (!Array.isArray(b.rulepacks) || b.rulepacks.length === 0) return false;
  if (!b.rulepacks.every((r) => r && typeof r.id === "string" && r.id !== "")) return false;
  return typeof b.signature_hex === "string" && /^[0-9a-f]+$/i.test(b.signature_hex);
}

/** Encode a string the way Go encoding/json does, including HTML escaping. */
export function goJSONString(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function goJSONNumber(value: number): string {
  if (!Number.isFinite(value)) {
    throw new Error("non-finite number in signed bundle payload");
  }
  return JSON.stringify(value);
}

function canonicalAny(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return goJSONNumber(value);
  if (typeof value === "string") return goJSONString(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalAny(item)).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${goJSONString(key)}:${canonicalAny(record[key])}`).join(",")}}`;
  }
  throw new Error(`unsupported value in signed bundle payload: ${typeof value}`);
}

function canonicalStringSlice(values: string[] | null | undefined, omitEmpty: boolean): string | null {
  if (values == null || values.length === 0) return omitEmpty ? null : values == null ? "null" : "[]";
  return `[${values.map((value) => goJSONString(value)).join(",")}]`;
}

function canonicalEntries(entries: Record<string, string>): string {
  const keys = Object.keys(entries).sort();
  return `{${keys.map((key) => `${goJSONString(key)}:${goJSONString(entries[key])}`).join(",")}}`;
}

/** Canonical signed payload: Go json.Marshal of a map (sorted keys). */
export function canonicalEntriesPayload(entries: Record<string, string>): string {
  return canonicalEntries(entries);
}

function canonicalEffective(effective: { from?: string; to?: string | null } | undefined): string {
  const from = goJSONString(effective?.from ?? "");
  if (effective?.to == null) return `{"from":${from}}`;
  return `{"from":${from},"to":${goJSONString(effective.to)}}`;
}

function canonicalInput(input: NonNullable<BundleManifest["rulepacks"][number]["inputs"]>[number]): string {
  const parts = [`"id":${goJSONString(input.id ?? "")}`, `"type":${goJSONString(input.type ?? "")}`];
  if (input.currency) parts.push(`"currency":${goJSONString(input.currency)}`);
  const values = canonicalStringSlice(input.values, true);
  if (values) parts.push(`"values":${values}`);
  if (input.pii) parts.push(`"pii":${goJSONString(input.pii)}`);
  if (input.mutable) parts.push(`"mutable":true`);
  if (input.ask) parts.push(`"ask":${goJSONString(input.ask)}`);
  return `{${parts.join(",")}}`;
}

function canonicalParameterValue(value: { from: string; to?: string; value: unknown }): string {
  const parts = [`"from":${goJSONString(value.from ?? "")}`];
  if (value.to) parts.push(`"to":${goJSONString(value.to)}`);
  parts.push(`"value":${canonicalAny(value.value)}`);
  return `{${parts.join(",")}}`;
}

function canonicalParameter(
  parameter: NonNullable<BundleManifest["rulepacks"][number]["parameters"]>[number],
): string {
  const parts = [`"id":${goJSONString(parameter.id ?? "")}`, `"type":${goJSONString(parameter.type ?? "")}`];
  if (parameter.currency) parts.push(`"currency":${goJSONString(parameter.currency)}`);
  const values =
    parameter.values == null
      ? "null"
      : `[${parameter.values.map((value) => canonicalParameterValue(value)).join(",")}]`;
  parts.push(`"values":${values}`);
  parts.push(`"source":${goJSONString(parameter.source ?? "")}`);
  parts.push(`"clause":${goJSONString(parameter.clause ?? "")}`);
  return `{${parts.join(",")}}`;
}

function canonicalDerived(derived: { id: string; expr: string }): string {
  return `{"id":${goJSONString(derived.id ?? "")},"expr":${goJSONString(derived.expr ?? "")}}`;
}

function canonicalCriterion(
  criterion: NonNullable<BundleManifest["rulepacks"][number]["criteria"]>[number],
): string {
  const parts = [`"id":${goJSONString(criterion.id ?? "")}`, `"kind":${goJSONString(criterion.kind ?? "")}`];
  if (criterion.when) parts.push(`"when":${goJSONString(criterion.when)}`);
  parts.push(`"source":${goJSONString(criterion.source ?? "")}`);
  parts.push(`"clause":${goJSONString(criterion.clause ?? "")}`);
  if (criterion.reason_key) parts.push(`"reason_key":${goJSONString(criterion.reason_key)}`);
  if (criterion.text_key) parts.push(`"text_key":${goJSONString(criterion.text_key)}`);
  return `{${parts.join(",")}}`;
}

function canonicalObjectSlice<T>(
  values: T[] | null | undefined,
  encode: (value: T) => string,
  omitEmpty: boolean,
): string | null {
  if (values == null || values.length === 0) return omitEmpty ? null : values == null ? "null" : "[]";
  return `[${values.map((value) => encode(value)).join(",")}]`;
}

function canonicalRulepack(rulepack: BundleManifest["rulepacks"][number]): string {
  const parts = [
    `"schema_version":${goJSONNumber(rulepack.schema_version ?? 0)}`,
    `"id":${goJSONString(rulepack.id ?? "")}`,
    `"version":${goJSONString(rulepack.version ?? "")}`,
    `"status":${goJSONString(rulepack.status ?? "")}`,
    `"jurisdiction":${goJSONString(rulepack.jurisdiction ?? "")}`,
    `"authority":${goJSONString(rulepack.authority ?? "")}`,
    `"effective":${canonicalEffective(rulepack.effective)}`,
    `"inputs":${canonicalObjectSlice(rulepack.inputs, canonicalInput, false)}`,
  ];
  const parameters = canonicalObjectSlice(rulepack.parameters, canonicalParameter, true);
  if (parameters) parts.push(`"parameters":${parameters}`);
  const derived = canonicalObjectSlice(rulepack.derived, canonicalDerived, true);
  if (derived) parts.push(`"derived":${derived}`);
  parts.push(`"criteria":${canonicalObjectSlice(rulepack.criteria, canonicalCriterion, false)}`);
  return `{${parts.join(",")}}`;
}

function compareRulepacks(a: BundleManifest["rulepacks"][number], b: BundleManifest["rulepacks"][number]): number {
  const idA = a.id ?? "";
  const idB = b.id ?? "";
  if (idA !== idB) return idA < idB ? -1 : 1;
  const versionA = a.version ?? "";
  const versionB = b.version ?? "";
  if (versionA !== versionB) return versionA < versionB ? -1 : 1;
  return 0;
}

/**
 * Canonical signed payload matching tools/bundle:
 * json.Marshal({entries, kid, public_key_pem, rulepacks}).
 */
export function canonicalSignedPayload(manifest: BundleManifest): string {
  const rulepacks = [...manifest.rulepacks].sort(compareRulepacks);
  return `{${[
    `"entries":${canonicalEntries(manifest.entries)}`,
    `"kid":${goJSONString(manifest.kid ?? "")}`,
    `"public_key_pem":${goJSONString(manifest.public_key_pem ?? "")}`,
    `"rulepacks":[${rulepacks.map((rulepack) => canonicalRulepack(rulepack)).join(",")}]`,
  ].join(",")}}`;
}

export function hexToBytes(hex: string): Uint8Array {
  if (!/^[0-9a-f]*$/i.test(hex) || hex.length % 2 !== 0) {
    throw new Error("invalid hex string");
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Convert an ECDSA ASN.1/DER signature (Go SignASN1) to raw r||s. */
export function derSignatureToRaw(der: Uint8Array): Uint8Array {
  let offset = 0;
  const readLength = (): number => {
    const first = der[offset++];
    if (first < 0x80) return first;
    const count = first & 0x7f;
    let length = 0;
    for (let i = 0; i < count; i++) length = (length << 8) | der[offset++];
    return length;
  };
  if (der[offset++] !== 0x30) throw new Error("signature is not a DER sequence");
  readLength();
  const readInteger = (): Uint8Array => {
    if (der[offset++] !== 0x02) throw new Error("signature integer missing");
    const length = readLength();
    let value = der.slice(offset, offset + length);
    offset += length;
    while (value.length > 32 && value[0] === 0) value = value.slice(1);
    if (value.length > 32) throw new Error("signature integer too large for P-256");
    const padded = new Uint8Array(32);
    padded.set(value, 32 - value.length);
    return padded;
  };
  const raw = new Uint8Array(64);
  raw.set(readInteger(), 0);
  raw.set(readInteger(), 32);
  return raw;
}

async function importPublicKey(key: CryptoKey | string): Promise<CryptoKey> {
  if (typeof key !== "string") {
    const algorithm = key.algorithm as EcKeyAlgorithm;
    if (algorithm.name !== "ECDSA" || algorithm.namedCurve !== "P-256") {
      throw new Error("verification key must use ECDSA P-256");
    }
    return key;
  }
  const base64 = key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey(
    "spki",
    der,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return bytesToHex(new Uint8Array(digest));
}

/**
 * Verify a bundle end to end. `files` maps entry paths to their raw
 * contents; every entry must be present and hash to its recorded
 * digest, entries and rulepacks must not diverge in count, and the
 * signature must verify against the configured public key.
 */
export async function verifyBundle(
  data: unknown,
  files: Record<string, Uint8Array | string>,
  publicKey: CryptoKey | string,
): Promise<BundleVerification> {
  const errors: string[] = [];
  if (!isValidBundle(data)) {
    return { ok: false, errors: ["bundle manifest is malformed"] };
  }
  if (Object.keys(data.entries).length !== data.rulepacks.length) {
    errors.push(
      `entries (${Object.keys(data.entries).length}) and rulepacks (${data.rulepacks.length}) diverge`,
    );
  }
  const seenPairs = new Set<string>();
  for (const rulepack of data.rulepacks) {
    const pair = `${rulepack.id}\0${rulepack.version ?? ""}`;
    if (seenPairs.has(pair)) {
      errors.push(`duplicate rulepack id ${rulepack.id} version ${rulepack.version ?? ""}`);
    }
    seenPairs.add(pair);
  }
  for (const [path, expected] of Object.entries(data.entries)) {
    const content = files[path];
    if (content === undefined) {
      errors.push(`missing file for entry ${path}`);
      continue;
    }
    const actual = await sha256Hex(content);
    if (actual !== expected.toLowerCase()) {
      errors.push(`digest mismatch for ${path}: manifest ${expected}, actual ${actual}`);
    }
  }
  try {
    const key = await importPublicKey(publicKey);
    // WebCrypto hashes with SHA-256 itself, matching Go signing the
    // SHA-256 digest of this same canonical payload.
    const payload = new TextEncoder().encode(canonicalSignedPayload(data));
    const valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      derSignatureToRaw(hexToBytes(data.signature_hex)),
      payload,
    );
    if (!valid) errors.push("ECDSA P-256 signature verification failed");
  } catch (err) {
    errors.push(`signature verification error: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { ok: errors.length === 0, errors };
}


export interface RegionalBundleEntry {
  slug: string;
  review_due: string;
  sha256: string;
}

export interface RegionalBundlePayload {
  region: string;
  created_at: string;
  wasm_sha256: string;
  rulepacks: RegionalBundleEntry[];
}

export interface RegionalBundle {
  payload: RegionalBundlePayload;
  signature_hex: string;
  wasm_base64: string;
  rulepacks: Record<string, string>;
}

export interface VerifiedRegionalBundle {
  region: string;
  createdAt: string;
  verifiedAt: number;
  wasm: ArrayBuffer;
  rulepacks: Array<{ slug: string; reviewDue: string; spec: Record<string, unknown> }>;
  original: RegionalBundle;
}

const regionalPUBLIC_KEY_PEM = process.env.NEXT_PUBLIC_KENRI_BUNDLE_PUBLIC_KEY ?? "";

function regionalhexToBytes(value: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})+$/i.test(value)) throw new Error("Invalid bundle signature encoding.");
  return Uint8Array.from(value.match(/.{2}/g)!, (part) => Number.parseInt(part, 16));
}

function regionalbase64ToBytes(value: string): Uint8Array {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error("Invalid WASM encoding in regional bundle.");
  }
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function regionalderToRaw(signature: Uint8Array): Uint8Array {
  // Go's ecdsa.SignASN1 emits DER; WebCrypto expects fixed-width r || s.
  let offset = 0;
  if (signature[offset++] !== 0x30) throw new Error("Invalid ECDSA signature.");
  let sequenceLength = signature[offset++];
  if (sequenceLength & 0x80) {
    const count = sequenceLength & 0x7f;
    sequenceLength = 0;
    for (let i = 0; i < count; i += 1) sequenceLength = (sequenceLength << 8) | signature[offset++];
  }
  if (offset + sequenceLength !== signature.length || signature[offset++] !== 0x02) {
    throw new Error("Invalid ECDSA signature.");
  }
  const rLength = signature[offset++];
  const r = signature.slice(offset, offset + rLength);
  offset += rLength;
  if (signature[offset++] !== 0x02) throw new Error("Invalid ECDSA signature.");
  const sLength = signature[offset++];
  const s = signature.slice(offset, offset + sLength);
  const trim = (value: Uint8Array) => value[0] === 0 ? value.slice(1) : value;
  const rr = trim(r);
  const ss = trim(s);
  if (rr.length > 32 || ss.length > 32) throw new Error("Invalid ECDSA signature size.");
  const raw = new Uint8Array(64);
  raw.set(rr, 32 - rr.length);
  raw.set(ss, 64 - ss.length);
  return raw;
}

async function regionalsha256Hex(value: BufferSource): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", value);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function regionalisRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function verifyRegionalBundle(input: unknown): Promise<VerifiedRegionalBundle> {
  if (!regionalPUBLIC_KEY_PEM.trim()) {
    throw new Error("This installation has no trusted regional-bundle verification key configured.");
  }
  if (!regionalisRecord(input) || !regionalisRecord(input.payload) || !regionalisRecord(input.rulepacks)) {
    throw new Error("The selected file is not a Kenri regional bundle.");
  }
  const bundle = input as unknown as RegionalBundle;
  const { payload } = bundle;
  if (
    typeof payload.region !== "string" || !payload.region.trim() ||
    typeof payload.created_at !== "string" || !Number.isFinite(Date.parse(payload.created_at)) ||
    !/^[0-9a-f]{64}$/i.test(payload.wasm_sha256) ||
    !Array.isArray(payload.rulepacks) ||
    typeof bundle.signature_hex !== "string" ||
    typeof bundle.wasm_base64 !== "string"
  ) throw new Error("The regional bundle manifest is incomplete or malformed.");

  const keyBytes = Uint8Array.from(
    atob(regionalPUBLIC_KEY_PEM.replace(/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s/g, "")),
    (character) => character.charCodeAt(0),
  );
  const publicKey = await crypto.subtle.importKey(
    "spki", keyBytes, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"],
  );
  const canonicalPayload = JSON.stringify(payload)
    .replace(/&/g, "\\u0026")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  const signedPayload = new TextEncoder().encode(canonicalPayload);
  const signature = regionalderToRaw(regionalhexToBytes(bundle.signature_hex));
  const validSignature = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" }, publicKey, signature, signedPayload,
  );
  if (!validSignature) throw new Error("Regional bundle signature is not trusted.");

  const wasm = regionalbase64ToBytes(bundle.wasm_base64);
  if (await regionalsha256Hex(wasm) !== payload.wasm_sha256.toLowerCase()) {
    throw new Error("The regional bundle WASM integrity check failed.");
  }

  const verifiedRulepacks: VerifiedRegionalBundle["rulepacks"] = [];
  const seen = new Set<string>();
  for (const entry of payload.rulepacks) {
    if (!regionalisRecord(entry) || typeof entry.slug !== "string" || !/^[a-z0-9-]+$/.test(entry.slug) ||
        typeof entry.review_due !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(entry.review_due) ||
        typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(entry.sha256) ||
        seen.has(entry.slug) || typeof bundle.rulepacks[entry.slug] !== "string") {
      throw new Error("The regional bundle contains an invalid or duplicate rulepack entry.");
    }
    seen.add(entry.slug);
    const raw = bundle.rulepacks[entry.slug];
    if (await regionalsha256Hex(new TextEncoder().encode(raw)) !== entry.sha256.toLowerCase()) {
      throw new Error(`Rulepack integrity check failed for ${entry.slug}.`);
    }
    const spec: unknown = JSON.parse(raw);
    if (!regionalisRecord(spec) || typeof spec.id !== "string" || !Array.isArray(spec.inputs) || !Array.isArray(spec.criteria)) {
      throw new Error(`Rulepack ${entry.slug} has an invalid specification.`);
    }
    verifiedRulepacks.push({ slug: entry.slug, reviewDue: entry.review_due, spec });
  }
  if (Object.keys(bundle.rulepacks).length !== seen.size) {
    throw new Error("The regional bundle contains unlisted rulepack data.");
  }

  const wasmBuffer = new Uint8Array(wasm.byteLength);
  wasmBuffer.set(wasm);

  return {
    region: payload.region,
    createdAt: payload.created_at,
    verifiedAt: Date.now(),
    wasm: wasmBuffer.buffer,
    rulepacks: verifiedRulepacks,
    original: bundle,
  };
}
