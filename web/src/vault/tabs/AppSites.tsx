"use client";

// One memory across the AI sites of the browser extension: for each AI, the
// folders the extension may offer in a new chat there. The choice is kept by
// the vault, with the app key, so the extension cannot widen it.

import { useState } from "react";
import { AI_SITES, foldersForSite, type AiSite, type OpenFolder, type SiteRules } from "@sigil/core";
import { ChatGptIcon, ClaudeIcon, GeminiIcon, GrokIcon, PerplexityIcon } from "@/components/icons";
import * as ops from "../ops";
import { errorText, useVault } from "../context";
import { Notice } from "../ui";

export const SITE_ICONS: Record<AiSite, typeof ClaudeIcon> = {
  chatgpt: ChatGptIcon,
  claude: ClaudeIcon,
  gemini: GeminiIcon,
  grok: GrokIcon,
  perplexity: PerplexityIcon,
};

const list = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/** What each AI may be shown, in a line each. */
export function SiteRulesSummary({ app, folders }: { app: Pick<ops.AppView, "folderIds" | "sites">; folders: OpenFolder[] }) {
  return (
    <ul className="site-rules" aria-label="What each AI may be shown" data-testid="site-rules">
      {AI_SITES.map((s) => {
        const Icon = SITE_ICONS[s.id];
        const ids = foldersForSite(app.sites, s.id, app.folderIds);
        const shown = folders.filter((f) => ids.includes(f.id)).map((f) => f.name);
        return (
          <li key={s.id} className="site-rule" data-site={s.id}>
            <Icon className="site-rule-icon" />
            <span className="site-rule-name">{s.name}</span>
            <span className="site-rule-folders">{shown.length ? list(shown) : "No folders"}</span>
          </li>
        );
      })}
    </ul>
  );
}

export function SiteRulesEditor({ app, onDone }: { app: ops.AppView; onDone(): void }) {
  const { api, vault, data, update } = useVault();
  const [rules, setRules] = useState<Record<AiSite, Set<string>>>(
    () => Object.fromEntries(AI_SITES.map((s) => [s.id, new Set(foldersForSite(app.sites, s.id, app.folderIds))])) as Record<AiSite, Set<string>>,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggle = (site: AiSite, folderId: string) =>
    setRules((r) => {
      const next = new Set(r[site]);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return { ...r, [site]: next };
    });

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const wanted: SiteRules = {};
      for (const s of AI_SITES) wanted[s.id] = [...rules[s.id]];
      const saved = await ops.setAppSites(api, vault, app, data.folders, wanted);
      update((d) => ({ ...d, apps: d.apps.map((a) => (a.id === app.id ? { ...a, folderIds: saved.folderIds, sites: saved.sites } : a)) }));
      onDone();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <div className="subpanel site-editor" data-testid="site-editor">
      <p className="small">
        Choose, for each AI, the folders the extension may offer when you start a new chat there. Nothing is added to a chat until you accept it, and every memory it opens is
        written to your read log with the AI it was for.
      </p>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {data.folders.length === 0 ? <p className="small muted">This vault has no folders yet.</p> : null}
      {data.folders.length > 0 ? (
        <div className="site-matrix-wrap">
          <table className="site-matrix">
            <thead>
              <tr>
                <th scope="col" className="site-matrix-folder">
                  Folder
                </th>
                {AI_SITES.map((s) => {
                  const Icon = SITE_ICONS[s.id];
                  return (
                    <th key={s.id} scope="col" data-site={s.id}>
                      <Icon className="site-rule-icon" />
                      <span className="site-matrix-name">{s.name}</span>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {data.folders.map((f) => (
                <tr key={f.id}>
                  <th scope="row" className="site-matrix-folder">
                    {f.name}
                  </th>
                  {AI_SITES.map((s) => (
                    <td key={s.id}>
                      <input type="checkbox" aria-label={`${s.name} may see ${f.name}`} data-site={s.id} checked={rules[s.id].has(f.id)} onChange={() => toggle(s.id, f.id)} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <div className="row form-actions">
        <button type="button" className="button button-small button-primary" disabled={busy} onClick={() => void save()}>
          {busy ? "Saving" : "Save what each AI may see"}
        </button>
        <button type="button" className="button button-small button-ghost" disabled={busy} onClick={onDone}>
          Cancel
        </button>
      </div>
    </div>
  );
}
