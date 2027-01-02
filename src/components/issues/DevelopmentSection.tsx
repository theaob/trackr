"use client";

import React, { useState } from "react";
import { formatDistanceToNow } from "date-fns";
import { GitCommitHorizontal, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft } from "lucide-react";
import type { DevLink } from "@/types";
import SectionHeader from "./SectionHeader";

const STATES: Record<string, { label: string; icon: React.ReactNode; className: string }> = {
  OPEN: { label: "Open", icon: <GitPullRequest />, className: "bg-success-soft text-success" },
  DRAFT: { label: "Draft", icon: <GitPullRequestDraft />, className: "bg-surface-sunk text-ink-2" },
  MERGED: { label: "Merged", icon: <GitMerge />, className: "bg-accent-soft text-accent" },
  CLOSED: { label: "Closed", icon: <GitPullRequestClosed />, className: "bg-danger-soft text-danger" },
};
const COMMITS_SHOWN = 5;

/** The pull requests and commits on GitHub that mention this issue. Nothing when there are none. */
export default function DevelopmentSection({ links = [] }: { links?: DevLink[] }) {
  const [showAll, setShowAll] = useState(false);
  if (links.length === 0) return null;
  const pulls = links.filter((l) => l.kind === "PULL_REQUEST");
  const commits = links.filter((l) => l.kind === "COMMIT");
  const shown = showAll ? commits : commits.slice(0, COMMITS_SHOWN);

  return (
    <div className="min-w-0">
      <SectionHeader title="Development" count={links.length} className="mb-1" />
      <ul className="divide-y divide-subtle overflow-hidden rounded-md border border-subtle">
        {[...pulls, ...shown].map((link) => {
          const state = link.kind === "PULL_REQUEST" ? (STATES[link.state ?? ""] ?? STATES.OPEN) : null;
          const ref = state ? `#${link.ref}` : link.ref.slice(0, 7);
          return (
            <li key={link.id} className="flex items-center gap-2 px-3 py-2 text-xs">
              <span aria-hidden="true" className="shrink-0 text-muted [&_svg]:h-4 [&_svg]:w-4">
                {state ? state.icon : <GitCommitHorizontal />}
              </span>
              <div className="min-w-0 flex-1">
                <a href={link.url} target="_blank" rel="noopener noreferrer" className="block truncate text-[13px] text-ink hover:text-accent hover:underline">
                  {link.title || ref}
                </a>
                <span className="block truncate text-muted">
                  {link.repo} <span className="font-mono">{ref}</span>
                  {link.author && ` by ${link.author}`}, {formatDistanceToNow(new Date(link.happenedAt), { addSuffix: true })}
                </span>
              </div>
              {state && <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${state.className}`}>{state.label}</span>}
            </li>
          );
        })}
      </ul>
      {commits.length > shown.length && (
        <button type="button" onClick={() => setShowAll(true)} className="mt-1 h-7 rounded-control px-2 text-xs font-medium text-ink-2 hover:bg-surface-sunk hover:text-ink">
          Show {commits.length - shown.length} more {commits.length - shown.length === 1 ? "commit" : "commits"}
        </button>
      )}
    </div>
  );
}
