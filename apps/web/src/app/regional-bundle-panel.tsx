"use client";

import { useEffect, useState } from "react";
import { verifyRegionalBundle } from "../lib/bundle-verify";
import {
  listRegionalBundles,
  saveRegionalBundle,
  type CachedRegionalBundle,
} from "../lib/vault-idb";

function formatDate(value: string | number) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

export function RegionalBundlePanel() {
  const [bundles, setBundles] = useState<CachedRegionalBundle[]>([]);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [online, setOnline] = useState(true);

  async function refresh() {
    try { setBundles(await listRegionalBundles()); } catch { setMessage("Regional bundle storage is unavailable in this browser."); }
  }

  useEffect(() => {
    setOnline(navigator.onLine);
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    void refresh();
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  async function importFile(file?: File) {
    if (!file) return;
    setBusy(true);
    setMessage("");
    try {
      const parsed: unknown = JSON.parse(await file.text());
      const verified = await verifyRegionalBundle(parsed);
      await saveRegionalBundle(verified);
      await refresh();
      setMessage(`Verified and saved ${verified.region} (${verified.rulepacks.length} rulepacks). No personal data was uploaded.`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not verify this regional bundle.");
    } finally {
      setBusy(false);
    }
  }

  function exportBundle(bundle: CachedRegionalBundle) {
    const blob = new Blob([JSON.stringify(bundle.original)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `kenri-${bundle.region.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}-bundle.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  return (
    <section className="panel regional-bundles" aria-labelledby="regional-bundles-heading">
      <div className="section-heading">
        <h2 id="regional-bundles-heading">Field-worker offline bundles</h2>
        <p>Import a signed regional bundle before travelling. Verification and eligibility checks run on this device.</p>
      </div>
      <p className="checker-message" role="status">
        {online ? "Online · ready to sync" : "Offline · using locally saved data"}
        {bundles.length > 0 ? ` · ${bundles.length} verified region(s) cached` : " · no regional bundles cached"}
      </p>
      <label className="bundle-upload">
        <span>Load signed regional bundle (.json)</span>
        <input
          type="file"
          accept="application/json,.json"
          disabled={busy}
          onChange={(event) => { void importFile(event.target.files?.[0]); event.currentTarget.value = ""; }}
        />
      </label>
      {busy && <p role="status">Checking signature and SHA-256 integrity…</p>}
      {message && <p className="checker-message" role="status">{message}</p>}
      {bundles.length > 0 && (
        <ul className="bundle-list">
          {bundles.map((bundle) => (
            <li key={bundle.region}>
              <div>
                <strong>{bundle.region}</strong>
                <p className="card-meta">{bundle.rulepacks.length} rulepacks · Last synced locally {formatDate(bundle.verifiedAt)} · Bundle created {formatDate(bundle.createdAt)}</p>
              </div>
              <button type="button" className="secondary" onClick={() => exportBundle(bundle)}>Export</button>
            </li>
          ))}
        </ul>
      )}
      <p className="card-meta">Bundle import/export is local-only. No telemetry or personal eligibility answers are transmitted.</p>
    </section>
  );
}
