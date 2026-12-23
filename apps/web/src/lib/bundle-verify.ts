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

const PUBLIC_KEY_PEM = process.env.NEXT_PUBLIC_KENRI_BUNDLE_PUBLIC_KEY ?? "";

function hexToBytes(value: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})+$/i.test(value)) throw new Error("Invalid bundle signature encoding.");
  return Uint8Array.from(value.match(/.{2}/g)!, (part) => Number.parseInt(part, 16));
}

function base64ToBytes(value: string): Uint8Array {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error("Invalid WASM encoding in regional bundle.");
  }
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function derToRaw(signature: Uint8Array): Uint8Array {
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

async function sha256Hex(value: BufferSource): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", value);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function verifyRegionalBundle(input: unknown): Promise<VerifiedRegionalBundle> {
  if (!PUBLIC_KEY_PEM.trim()) {
    throw new Error("This installation has no trusted regional-bundle verification key configured.");
  }
  if (!isRecord(input) || !isRecord(input.payload) || !isRecord(input.rulepacks)) {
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
    atob(PUBLIC_KEY_PEM.replace(/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s/g, "")),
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
  const signature = derToRaw(hexToBytes(bundle.signature_hex));
  const validSignature = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" }, publicKey, signature, signedPayload,
  );
  if (!validSignature) throw new Error("Regional bundle signature is not trusted.");

  const wasm = base64ToBytes(bundle.wasm_base64);
  if (await sha256Hex(wasm) !== payload.wasm_sha256.toLowerCase()) {
    throw new Error("The regional bundle WASM integrity check failed.");
  }

  const verifiedRulepacks: VerifiedRegionalBundle["rulepacks"] = [];
  const seen = new Set<string>();
  for (const entry of payload.rulepacks) {
    if (!isRecord(entry) || typeof entry.slug !== "string" || !/^[a-z0-9-]+$/.test(entry.slug) ||
        typeof entry.review_due !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(entry.review_due) ||
        typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(entry.sha256) ||
        seen.has(entry.slug) || typeof bundle.rulepacks[entry.slug] !== "string") {
      throw new Error("The regional bundle contains an invalid or duplicate rulepack entry.");
    }
    seen.add(entry.slug);
    const raw = bundle.rulepacks[entry.slug];
    if (await sha256Hex(new TextEncoder().encode(raw)) !== entry.sha256.toLowerCase()) {
      throw new Error(`Rulepack integrity check failed for ${entry.slug}.`);
    }
    const spec: unknown = JSON.parse(raw);
    if (!isRecord(spec) || typeof spec.id !== "string" || !Array.isArray(spec.inputs) || !Array.isArray(spec.criteria)) {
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
