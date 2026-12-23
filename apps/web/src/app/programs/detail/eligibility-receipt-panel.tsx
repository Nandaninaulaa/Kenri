"use client";

import { useRef, useState, type ChangeEvent } from "react";
import type { WasmDecision } from "../../../lib/wasm-engine";
import {
  generateReceiptKeyPair, signEligibilityReceipt, verifyEligibilityReceipt,
  exportReceiptPublicKeyJwk, importReceiptPublicKeyJwk,
} from "../../../../../../packages/consent/receipts.mjs";
import {
  encryptForRecipient, importECDHPublicKeyJwk,
} from "../../../../../../packages/consent/sharing.mjs";
import {
  serializeEligibilityReceipt, parseEligibilityReceipt,
} from "../../../../../../packages/packet/eligibility_receipt.mjs";

function downloadReceipt(json: string) {
  const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "kenri-eligibility-receipt.json";
  link.click();
  URL.revokeObjectURL(url);
}

export function EligibilityReceiptPanel({ decision }: { decision: WasmDecision }) {
  const [busy, setBusy] = useState(false);
  const [receiptJson, setReceiptJson] = useState("");
  const [signerKey, setSignerKey] = useState("");
  const [trustedKey, setTrustedKey] = useState("");
  const [message, setMessage] = useState("");
  const [verification, setVerification] = useState("");
  const [caseworkerKey, setCaseworkerKey] = useState("");
  const [encryptedPayload, setEncryptedPayload] = useState("");
  const [shareMessage, setShareMessage] = useState("");
  const encryptRevision = useRef(0);

  function invalidateEncryptedPayload() {
    encryptRevision.current += 1;
    setEncryptedPayload("");
    setShareMessage("");
  }

  async function exportReceipt() {
    setBusy(true);
    setMessage("");
    invalidateEncryptedPayload();
    try {
      // Ephemeral, non-extractable private key stays inside this browser tab.
      // It does NOT make the check an official, issuer-verified determination.
      const pair = await generateReceiptKeyPair();
      const signed = await signEligibilityReceipt(pair.privateKey, decision);
      const publicJwk = await exportReceiptPublicKeyJwk(pair.publicKey);
      const json = serializeEligibilityReceipt(signed, publicJwk);
      setReceiptJson(json);
      setSignerKey(JSON.stringify(publicJwk));
      downloadReceipt(json);
      setMessage("Answer-free receipt downloaded. Share the public key through an independently trusted channel.");
    } catch {
      setMessage("Could not create a signed receipt on this device.");
    } finally {
      setBusy(false);
    }
  }

  async function verify() {
    setBusy(true);
    setVerification("");
    try {
      const { receipt, publicKey } = parseEligibilityReceipt(receiptJson);
      const key = trustedKey.trim() ? JSON.parse(trustedKey) as JsonWebKey : publicKey;
      const imported = await importReceiptPublicKeyJwk(key);
      const valid = await verifyEligibilityReceipt(imported, receipt);
      if (!valid) {
        setVerification("Invalid signature, altered fields, or public-key mismatch.");
      } else if (trustedKey.trim()) {
        setVerification("Signature valid against the supplied trusted public key. This verifies integrity, not agency approval or eligibility.");
      } else {
        setVerification("Signature mathematically valid with the embedded key only. Signer identity is NOT trusted; independently verify the public key.");
      }
    } catch {
      setVerification("Invalid receipt or public-key JSON.");
    } finally {
      setBusy(false);
    }
  }

  async function copyReceipt() {
    try {
      await navigator.clipboard.writeText(receiptJson);
      setMessage("Receipt JSON copied for offline transfer or QR encoding.");
    } catch {
      setMessage("Clipboard unavailable. Copy the JSON from the field below.");
    }
  }

  function onReceiptChange(event: ChangeEvent<HTMLTextAreaElement>) {
    setReceiptJson(event.target.value);
    setVerification("");
    invalidateEncryptedPayload();
  }

  async function encryptForCaseworker() {
    const revision = ++encryptRevision.current;
    setBusy(true);
    setShareMessage("");
    setEncryptedPayload("");
    try {
      const trimmed = caseworkerKey.trim();
      if (!trimmed) {
        setShareMessage("Paste the caseworker's ECDH P-256 public key (JWK).");
        return;
      }
      const jwk = JSON.parse(trimmed) as JsonWebKey;
      const recipientKey = await importECDHPublicKeyJwk(jwk);
      const source = receiptJson.trim()
        ? JSON.parse(receiptJson)
        : await (async () => {
          const pair = await generateReceiptKeyPair();
          const signed = await signEligibilityReceipt(pair.privateKey, decision);
          const publicJwk = await exportReceiptPublicKeyJwk(pair.publicKey);
          const json = serializeEligibilityReceipt(signed, publicJwk);
          if (revision === encryptRevision.current) {
            setReceiptJson(json);
            setSignerKey(JSON.stringify(publicJwk));
          }
          return JSON.parse(json);
        })();
      const envelope = await encryptForRecipient(recipientKey, source);
      if (revision !== encryptRevision.current) {
        return;
      }
      setEncryptedPayload(JSON.stringify(envelope, null, 2));
      setShareMessage("Receipt encrypted locally for the caseworker. It has not been uploaded anywhere.");
    } catch {
      if (revision !== encryptRevision.current) {
        return;
      }
      setShareMessage("Could not encrypt receipt. Check that the caseworker key is a valid ECDH P-256 public key (JWK).");
    } finally {
      setBusy(false);
    }
  }

  async function copyEncrypted() {
    try {
      await navigator.clipboard.writeText(encryptedPayload);
      setShareMessage("Encrypted payload copied. Share it separately with your caseworker.");
    } catch {
      setShareMessage("Clipboard unavailable. Copy the encrypted JSON from the field below.");
    }
  }

  function downloadEncrypted() {
    const url = URL.createObjectURL(new Blob([encryptedPayload], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "kenri-encrypted-receipt.json";
    link.click();
    URL.revokeObjectURL(url);
  }

  return (
    <details className="panel">
      <summary>Answer-free eligibility receipt (optional)</summary>
      <p className="muted">Only the scheme, rule version, two digests, outcome, and date are signed. No personal answers are exported. The signature is generated on your device; it does not certify a government decision.</p>
      <div className="actions">
        <button type="button" className="secondary" disabled={busy} onClick={() => void exportReceipt()}>Export answer-free receipt</button>
        <button type="button" className="secondary" disabled={!receiptJson || busy} onClick={() => void copyReceipt()}>Copy JSON for offline QR</button>
      </div>
      {signerKey && (
        <details>
          <summary>View signing public key (JWK)</summary>
          <p className="muted">Verify this key independently before treating a signature as trusted.</p>
          <textarea aria-label="Signing public key" readOnly value={signerKey} rows={3} />
        </details>
      )}
      <p role="status">{message}</p>
      <h3>Verify receipt offline</h3>
      <p className="muted">Paste downloaded receipt JSON or scan QR-encoded JSON. No network request is made. Provide a known trusted public key to authenticate the signer, rather than trusting the key packaged with the receipt.</p>
      <label className="question">
        Receipt JSON
        <textarea value={receiptJson} onChange={onReceiptChange} rows={5} autoComplete="off" />
      </label>
      <label className="question">
        Independently trusted public key (JWK, optional)
        <textarea value={trustedKey} onChange={(event) => setTrustedKey(event.target.value)} rows={3} autoComplete="off" />
      </label>
      <div className="actions">
        <button type="button" className="secondary" disabled={busy || !receiptJson.trim()} onClick={() => void verify()}>Verify receipt</button>
      </div>
      <p role="status">{verification}</p>
      <h3>Encrypt receipt for caseworker</h3>
      <p className="muted">Optional local handoff. The receipt is encrypted in this browser using a fresh ephemeral ECDH P-256 key and is never uploaded to Kenri. Only the caseworker holding the matching private key can decrypt it.</p>
      <label className="question">
        Caseworker public key (ECDH P-256 JWK)
        <textarea
          value={caseworkerKey}
          onChange={(event) => {
            setCaseworkerKey(event.target.value);
            invalidateEncryptedPayload();
          }}
          rows={3}
          autoComplete="off"
        />
      </label>
      <div className="actions">
        <button type="button" className="secondary" disabled={busy || !caseworkerKey.trim()} onClick={() => void encryptForCaseworker()}>
          Encrypt receipt for caseworker
        </button>
        <button type="button" className="secondary" disabled={!encryptedPayload || busy} onClick={() => void copyEncrypted()}>
          Copy encrypted JSON
        </button>
        <button type="button" className="secondary" disabled={!encryptedPayload || busy} onClick={downloadEncrypted}>
          Download encrypted JSON
        </button>
      </div>
      {encryptedPayload && (
        <label className="question">
          Encrypted receipt envelope
          <textarea aria-label="Encrypted receipt envelope" readOnly value={encryptedPayload} rows={6} />
        </label>
      )}
      <p role="status">{shareMessage}</p>
    </details>
  );
}
