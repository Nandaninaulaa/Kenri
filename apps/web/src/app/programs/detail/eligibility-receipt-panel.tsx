"use client";

import { useState, type ChangeEvent } from "react";
import type { WasmDecision } from "../../../lib/wasm-engine";
import {
  generateReceiptKeyPair, signEligibilityReceipt, verifyEligibilityReceipt,
  exportReceiptPublicKeyJwk, importReceiptPublicKeyJwk, exportReceiptPublicKeySpki,
} from "../../../../../../packages/consent/receipts.mjs";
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

  async function exportReceipt() {
    setBusy(true);
    setMessage("");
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
    </details>
  );
}
