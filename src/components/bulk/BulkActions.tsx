"use client";

import React, { useState } from "react";
import { Loader2, MoreHorizontal } from "lucide-react";
import type { PriorityLevel, Project, User, Version, WorkflowStatus } from "@/types";
import { PriorityIcon } from "@/components/common/IssueIcons";
import UserAvatar from "@/components/common/UserAvatar";
import { Button } from "@/components/ui/Button";
import { Dialog, DialogContent } from "@/components/ui/Dialog";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/Menu";
import { useToast } from "@/components/ui/Toast";
import { cn } from "@/components/ui/cn";
import type { useProjectPermissions } from "@/hooks/useProjectPermissions";
import { bulkDeleteIssues, bulkEditIssues, bulkWatch, undoBulkEdit } from "@/lib/actions/bulkIssues";
import type { TransferResult } from "@/lib/actions/issueTransfer";
import { inBatches, type BulkChanges, type BulkFailure, type BulkResult, type BulkUndo } from "@/lib/bulkIssues";
import { PRIORITY_LEVELS } from "@/lib/issueRules";
import { activeUsers } from "@/lib/people";
import { takesIssues } from "@/lib/versionRules";
import { prettifyStatusName } from "@/lib/workflowDisplay";
import BulkEditDialog from "./BulkEditDialog";
import TransferDialog from "./TransferDialog";

const UNDO_FOR = 15_000;
const plural = (n: number) => `${n.toLocaleString()} ${n === 1 ? "issue" : "issues"}`;

/**
 * What can be done to the selected issues, in the Issues table and the
 * backlog: a toolbar while any are selected, its dialogs, how far a long
 * change has got, what couldn't be changed, and undo.
 */
export default function BulkActions({
  project,
  permissions,
  selectedIds,
  onSelect,
  onChanged,
  holding,
  keyOf,
  statuses,
  users,
  versions,
  className,
  children,
}: {
  project: Project;
  permissions: ReturnType<typeof useProjectPermissions>;
  selectedIds: string[];
  onSelect: (ids: string[]) => void;
  /** Get the list again: something in it changed. */
  onChanged: () => Promise<unknown>;
  /** From useLiveRefresh, so the list doesn't refresh halfway. */
  holding: <A extends unknown[], R>(work: (...args: A) => Promise<R>) => (...args: A) => Promise<R>;
  keyOf: (id: string) => string | undefined;
  statuses: Pick<WorkflowStatus, "name">[];
  users: User[];
  versions: Version[];
  className?: string;
  /** The screen's own buttons, before the others. */
  children?: React.ReactNode;
}) {
  const { toast } = useToast();
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [dialog, setDialog] = useState<"edit" | "copy" | "move" | "delete" | null>(null);
  const [results, setResults] = useState<{ title: string; failed: BulkFailure[]; undo: BulkUndo[] } | null>(null);
  const count = selectedIds.length;
  const busy = progress !== null;

  /** Say how it went. What failed stays selected, to try again or look into. */
  const report = (done: string, res: Pick<BulkResult, "succeeded" | "failed" | "undo">) => {
    onSelect(res.failed.map((f) => f.id));
    if (res.failed.length) {
      const named = res.failed.map((f) => ({ ...f, key: f.key ?? keyOf(f.id) ?? null }));
      setResults({ title: `${done} ${res.succeeded.toLocaleString()} of ${plural(res.succeeded + res.failed.length)}`, failed: named, undo: res.undo });
      return;
    }
    toast({
      title: `${done} ${plural(res.succeeded)}`,
      tone: "success",
      ...(res.undo.length ? { duration: UNDO_FOR, action: { label: "Undo", onClick: () => undo(res.undo) } } : { duration: 2500 }),
    });
  };

  const run = holding(async <T,>(done: string, items: T[], work: (batch: T[]) => Promise<BulkResult | { success: false; error: string }>, idOf?: (item: T) => string) => {
    setProgress({ done: 0, total: items.length });
    const res = await inBatches(items, work, { idOf, onProgress: (n) => setProgress({ done: n, total: items.length }) });
    await onChanged();
    setProgress(null);
    report(done, res);
  });

  const edit = (changes: BulkChanges) => run("Changed", selectedIds, (ids) => bulkEditIssues(ids, changes));
  const undo = (entries: BulkUndo[]) => {
    setResults(null);
    return run("Put back", entries, undoBulkEdit, (e) => e.id);
  };
  const transferred = async (kind: "copy" | "move", res: TransferResult) => {
    setDialog(null);
    await onChanged();
    report(kind === "copy" ? "Copied" : "Moved", { succeeded: res.done.length, failed: res.failed, undo: [] });
  };

  return (
    <>
      {count > 0 && (
        <div role="toolbar" aria-label="Selected issues" className={cn("flex flex-wrap items-center gap-1.5", className)}>
          <span className="px-1 text-[13px] font-medium text-ink">{count.toLocaleString()} selected</span>
          {children}
          {permissions.canEditIssue && (
            <>
              <Menu>
                <MenuTrigger asChild>
                  <Button size="sm" disabled={busy}>
                    Status…
                  </Button>
                </MenuTrigger>
                <MenuContent className="max-h-80 overflow-y-auto">
                  {statuses.map((s) => (
                    <MenuItem key={s.name} onSelect={() => edit({ fields: { status: s.name } })}>
                      {prettifyStatusName(s.name)}
                    </MenuItem>
                  ))}
                </MenuContent>
              </Menu>
              <Menu>
                <MenuTrigger asChild>
                  <Button size="sm" disabled={busy}>
                    Assignee…
                  </Button>
                </MenuTrigger>
                <MenuContent className="max-h-80 overflow-y-auto">
                  <MenuItem onSelect={() => edit({ fields: { assigneeId: null } })}>Unassigned</MenuItem>
                  {activeUsers(users).map((u) => (
                    <MenuItem key={u.id} icon={<UserAvatar user={u} size="xs" />} onSelect={() => edit({ fields: { assigneeId: u.id } })}>
                      {u.name}
                    </MenuItem>
                  ))}
                </MenuContent>
              </Menu>
              <Menu>
                <MenuTrigger asChild>
                  <Button size="sm" disabled={busy}>
                    Priority…
                  </Button>
                </MenuTrigger>
                <MenuContent>
                  {PRIORITY_LEVELS.map((p) => (
                    <MenuItem key={p} icon={<PriorityIcon priority={p as PriorityLevel} className="h-4 w-4" />} onSelect={() => edit({ fields: { priority: p as PriorityLevel } })}>
                      {p.charAt(0) + p.slice(1).toLowerCase()}
                    </MenuItem>
                  ))}
                </MenuContent>
              </Menu>
              <Button size="sm" disabled={busy} onClick={() => setDialog("edit")}>
                Edit fields…
              </Button>
            </>
          )}
          <Menu>
            <MenuTrigger asChild>
              <Button size="sm" disabled={busy}>
                <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                More
              </Button>
            </MenuTrigger>
            <MenuContent align="end">
              <MenuItem onSelect={() => run("Now watching", selectedIds, (ids) => bulkWatch(ids, true))}>Watch</MenuItem>
              <MenuItem onSelect={() => run("Stopped watching", selectedIds, (ids) => bulkWatch(ids, false))}>Stop watching</MenuItem>
              <MenuSeparator />
              <MenuItem onSelect={() => setDialog("copy")}>Copy…</MenuItem>
              {permissions.canDeleteIssue && (
                <>
                  <MenuItem onSelect={() => setDialog("move")}>Move to project…</MenuItem>
                  <MenuSeparator />
                  <MenuItem danger onSelect={() => setDialog("delete")}>
                    Delete…
                  </MenuItem>
                </>
              )}
            </MenuContent>
          </Menu>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => onSelect([])}>
            Clear
          </Button>
          {progress && (
            <span role="status" className="flex items-center gap-1.5 px-1 text-xs text-ink-2">
              <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
              {progress.total > progress.done && progress.done > 0 ? `${progress.done.toLocaleString()} of ${progress.total.toLocaleString()} done` : "Working…"}
            </span>
          )}
        </div>
      )}

      {dialog === "edit" && (
        <BulkEditDialog
          projectId={project.id}
          isKanban={project.boardType === "KANBAN"}
          count={count}
          statuses={statuses}
          users={users}
          versions={versions.filter(takesIssues)}
          onClose={() => setDialog(null)}
          onApply={(changes) => {
            setDialog(null);
            edit(changes);
          }}
        />
      )}
      {(dialog === "copy" || dialog === "move") && (
        <TransferDialog kind={dialog} issueIds={selectedIds} projectId={project.id} onClose={() => setDialog(null)} onDone={(res) => transferred(dialog, res)} />
      )}
      <Dialog open={dialog === "delete"} onOpenChange={(open) => !open && setDialog(null)}>
        <DialogContent
          size="sm"
          role="alertdialog"
          title={`Delete ${plural(count)}?`}
          description="Their comments, history and attachments are deleted for everyone. This can't be undone. Only an issue's reporter or a project administrator can delete it; others stay."
          footer={
            <>
              <Button onClick={() => setDialog(null)}>Cancel</Button>
              <Button
                variant="danger"
                onClick={() => {
                  setDialog(null);
                  run("Deleted", selectedIds, bulkDeleteIssues);
                }}
              >
                Delete {plural(count)}
              </Button>
            </>
          }
        />
      </Dialog>
      <Dialog open={results !== null} onOpenChange={(open) => !open && setResults(null)}>
        {results && (
          <DialogContent
            title={results.title}
            description="These couldn't be done. They're still selected, so you can try something else with them."
            footer={
              <>
                {results.undo.length > 0 && <Button onClick={() => undo(results.undo)}>Undo the changes that were made</Button>}
                <Button variant="primary" onClick={() => setResults(null)}>
                  Close
                </Button>
              </>
            }
          >
            <ul className="flex flex-col divide-y divide-subtle text-[13px]">
              {results.failed.map((f) => (
                <li key={f.id} className="flex gap-3 py-1.5">
                  <span className="w-24 shrink-0 font-mono text-xs leading-5 text-ink-2">{f.key ?? "Unknown"}</span>
                  <span className="min-w-0 text-ink">{f.error}</span>
                </li>
              ))}
            </ul>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}
