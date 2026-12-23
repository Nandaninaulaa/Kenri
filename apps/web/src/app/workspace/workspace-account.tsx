import type { SupabaseClient } from "@supabase/supabase-js";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { fetchLivePrograms, programDetailHref, type LiveProgram } from "../../lib/cloud-programs";
import { programs } from "../../lib/programs";
import {
  buildComparableProgram,
  comparePrograms,
  formatRequirementCell,
} from "../../lib/program-comparison";

interface DirectoryLink { key: string; title: string; region: string; href: string; live?: LiveProgram }

const bundledLinks: DirectoryLink[] = programs.map((program) => ({
  key: program.slug, title: program.title, region: program.region, href: `/programs/${program.slug}/`,
}));

export function WorkspaceAccount({ client, displayName, refresh, onProfileSaved, pendingProgram, onClearProgram }: {
  client: SupabaseClient; displayName: string; refresh: number; onProfileSaved: (name: string) => void;
  pendingProgram?: string; onClearProgram: () => void;
}) {
  const [saved, setSaved] = useState<string[]>();
  const [live, setLive] = useState<DirectoryLink[]>([]);
  const [directoryUnavailable, setDirectoryUnavailable] = useState(false);
  const [directoryReady, setDirectoryReady] = useState(false);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [savedLoadError, setSavedLoadError] = useState(false);
  const [selectedForCompare, setSelectedForCompare] = useState<string[]>([]);
  const pendingHeading = useRef<HTMLHeadingElement>(null);
  const mutationSeq = useRef(0);

  useEffect(() => {
    if (pendingProgram) pendingHeading.current?.focus();
  }, [pendingProgram]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const seqAtStart = mutationSeq.current;
    void client.from("workspace_saved_programs").select("program_key").order("saved_at", { ascending: false })
      .abortSignal(controller.signal)
      .then(({ data, error: failure }) => {
        if (!active || controller.signal.aborted || mutationSeq.current !== seqAtStart) return;
        setSavedLoadError(Boolean(failure));
        if (!failure) setSaved(data.map((item) => item.program_key));
      }, () => {
        if (active && !controller.signal.aborted) setSavedLoadError(true);
      });
    void fetchLivePrograms(controller.signal).then((entries) => {
      if (!active || controller.signal.aborted) return;
      setDirectoryUnavailable(false);
      setDirectoryReady(true);
      setLive(entries.map((entry) => ({
        key: `published-${entry.id}`, title: entry.title, region: entry.region, href: programDetailHref(entry.id), live: entry,
      })));
    }).catch(() => { if (active && !controller.signal.aborted) setDirectoryUnavailable(true); });
    return () => {
      active = false;
      if (!controller.signal.aborted) controller.abort("unmount");
    };
  }, [client, refresh]);

  const directory = [...bundledLinks, ...live];
  const requested = directory.find(({ key }) => key === pendingProgram);
  const search = query.trim().toLowerCase();
  const matches = search.length >= 2
    ? directory.filter((entry) => `${entry.title} ${entry.region}`.toLowerCase().includes(search) && !saved?.includes(entry.key)).slice(0, 8)
    : [];

  async function change(operation: () => PromiseLike<{ error: { message: string } | null }>, success: string) {
    setBusy(true);
    setMessage("");
    setError("");
    try {
      const result = await operation();
      if (result.error) setError(result.error.message);
      else setMessage(success);
    } catch {
      setError("The request could not finish. Try again.");
    } finally {
      setBusy(false);
    }
  }

  function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = new FormData(event.currentTarget).get("displayName");
    void change(async () => {
      const result = await client.rpc("workspace_update_profile", { display_name_input: name });
      if (!result.error) onProfileSaved(result.data.display_name);
      return result;
    }, "Profile saved.");
  }

  function toggleSave(key: string, remove: boolean) {
    mutationSeq.current += 1;
    void change(async () => {
      const store = client.from("workspace_saved_programs");
      const result = remove
        ? await store.delete().eq("program_key", key)
        : await store.upsert({ program_key: key }, { onConflict: "member_id,program_key", ignoreDuplicates: true });
      if (!result.error) {
        setSaved((current) => remove ? current?.filter((entry) => entry !== key) : [key, ...(current ?? []).filter((entry) => entry !== key)]);
        if (remove) setSelectedForCompare((current) => current.filter((entry) => entry !== key));
        if (!remove && key === pendingProgram) onClearProgram();
      }
      return result;
    }, remove ? "Program removed from your saved list." : "Program saved to your account.");
  }

  function toggleCompare(key: string) {
    setSelectedForCompare((current) =>
      current.includes(key) ? current.filter((entry) => entry !== key) : [...current, key],
    );
  }

  const comparedPrograms = selectedForCompare.map((key) => {
    const entry = directory.find((program) => program.key === key);
    return buildComparableProgram(key, entry?.live);
  });
  const comparison = comparePrograms(comparedPrograms);

  return (
    <section id="workspace-account" className="workspace-account" aria-label="My account">
      <section className="panel">
        <h2>My profile</h2>
        <p>Your display name appears in the editorial workspace.</p>
        <form onSubmit={saveProfile} key={displayName}>
          <label>Display name<input name="displayName" defaultValue={displayName} required maxLength={80} disabled={busy} /></label>
          <button type="submit" className="secondary" disabled={busy}>Save profile</button>
        </form>
      </section>
      <section className="panel" id="workspace-saved">
        <h2>Saved programs</h2>
        <p>Keep a private shortlist of official guidance. Eligibility answers stay in your browser.</p>
        {pendingProgram && <section className="workspace-actions" aria-labelledby="workspace-save-request">
          <h3 id="workspace-save-request" ref={pendingHeading} tabIndex={-1}>Save this program</h3>
          {requested ? <p><a href={requested.href} rel="noreferrer">{requested.title}</a>{saved?.includes(requested.key) ? " is already saved." : ""}</p>
            : <p>{directoryUnavailable ? "The live directory could not load. Use Refresh to try again."
              : directoryReady ? "This program is no longer available in the directory." : "Looking up the selected program…"}</p>}
          <div className="actions">
            {requested && saved && !saved.includes(requested.key) && <button className="primary" type="button" disabled={busy || savedLoadError}
              onClick={() => toggleSave(requested.key, false)}>Add to saved programs</button>}
            <button className="secondary" type="button" disabled={busy} onClick={onClearProgram}>Dismiss</button>
          </div>
        </section>}
        {savedLoadError && <p role="alert">Your saved programs could not load. Use Refresh to try again.</p>}
        {directoryUnavailable && <p role="status">Recently published listings could not load.</p>}
        {saved && <>
          <label>Find a program to save<input type="search" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
          {matches.length > 0 && <ul className="workspace-imports" aria-label="Matching programs">{matches.map((entry) => (
            <li key={entry.key}><span>{entry.title} <small>· {entry.region}</small></span>
              <button type="button" className="secondary" disabled={busy} onClick={() => toggleSave(entry.key, false)} aria-label={`Save ${entry.title}`}>Save</button></li>
          ))}</ul>}
          {search.length >= 2 && !matches.length && <p role="status">No unsaved programs match.</p>}
          {saved.length > 0 ? <ul className="workspace-imports" aria-label="Your saved programs">{saved.map((key) => {
            const entry = directory.find((program) => program.key === key);
            const isCompared = selectedForCompare.includes(key);
            return <li key={key}>{entry ? <a href={entry.href} rel="noreferrer">{entry.title}</a> : <span>Listing unavailable</span>}
              <div className="actions">
                <button
                  type="button"
                  className="secondary"
                  aria-pressed={isCompared}
                  onClick={() => toggleCompare(key)}
                  aria-label={isCompared ? `Remove ${entry?.title ?? "unavailable listing"} from comparison` : `Compare ${entry?.title ?? "unavailable listing"}`}
                >
                  {isCompared ? "In comparison" : "Compare"}
                </button>
                <button type="button" className="secondary" disabled={busy} onClick={() => toggleSave(key, true)} aria-label={`Remove ${entry?.title ?? "unavailable listing"}`}>Remove</button>
              </div></li>;
          })}</ul> : <p>You haven’t saved any programs yet.</p>}
        </>}
      </section>
      <section className="panel" id="workspace-compare" aria-label="Saved program comparison">
        <header className="checker-header">
          <div>
            <h2>Compare saved programs</h2>
            <p>Review requirements, official links, and review dates side by side.</p>
          </div>
          {selectedForCompare.length > 0 && (
            <button type="button" className="secondary" onClick={() => setSelectedForCompare([])}>
              Clear comparison
            </button>
          )}
        </header>
        {selectedForCompare.length === 0 ? (
          <p className="muted">Select saved programs above using “Compare” to view them side by side.</p>
        ) : (
          <div style={{ overflowX: "auto" }} role="region" aria-label="Comparison table">
            <table className="comparison-table">
              <thead>
                <tr>
                  <th scope="col">Detail</th>
                  {comparison.programs.map((program) => (
                    <th scope="col" key={program.key}>
                      <div>{program.title}</div>
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => toggleCompare(program.key)}
                        aria-label={`Remove ${program.title} from comparison`}
                      >
                        Remove
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">Description</th>
                  {comparison.programs.map((program) => (
                    <td key={program.key}>{program.description ?? "Not available"}</td>
                  ))}
                </tr>
                <tr>
                  <th scope="row">Region &amp; authority</th>
                  {comparison.programs.map((program) => (
                    <td key={program.key}>
                      {[program.region, program.authority].filter(Boolean).join(" · ") || "Not available"}
                    </td>
                  ))}
                </tr>
                <tr>
                  <th scope="row">Official URL</th>
                  {comparison.programs.map((program) => (
                    <td key={program.key}>
                      {program.source ? (
                        <a href={program.source} target="_blank" rel="noreferrer">{program.source}</a>
                      ) : "Not available"}
                    </td>
                  ))}
                </tr>
                <tr>
                  <th scope="row">Review date</th>
                  {comparison.programs.map((program) => (
                    <td key={program.key}>{program.reviewDate ?? "Not available"}</td>
                  ))}
                </tr>
                {comparison.requirementRows.length === 0 ? (
                  <tr>
                    <th scope="row">Eligibility requirements</th>
                    <td colSpan={comparison.programs.length}>No structured eligibility criteria available for the selected programs.</td>
                  </tr>
                ) : (
                  comparison.requirementRows.map((row) => (
                    <tr key={row.id} data-match-status={row.status}>
                      <th scope="row">
                        {row.label}
                        {comparison.programs.length >= 2 && (
                          <div><small>{row.status === "matching" ? "Matching" : "Differs"}</small></div>
                        )}
                      </th>
                      {row.values.map((cell, index) => (
                        <td key={`${row.id}-${comparison.programs[index].key}`}>
                          {formatRequirementCell(cell)}
                        </td>
                      ))}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {error && <p className="checker-message" role="alert">{error}</p>}
      {message && <p className="checker-message" role="status">{message}</p>}
    </section>
  );
}
