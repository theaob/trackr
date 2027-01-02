"use client";

import React, { useEffect, useState } from "react";
import CustomFieldRenderer from "@/components/common/CustomFieldRenderer";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { Dialog, DialogContent } from "@/components/ui/Dialog";
import { Field, Input } from "@/components/ui/Field";
import { Select } from "@/components/ui/Select";
import { isBlankFieldValue } from "@/lib/customFieldValues";
import { prettifyStatusName } from "@/lib/workflowDisplay";
import {
  copyIssues,
  getTransferProjects,
  moveIssues,
  previewTransfer,
  type TransferPreview,
  type TransferResult,
} from "@/lib/actions/issueTransfer";

const AUTO = "";
const LISTED = 6;

/** Copies issues, or moves them to another project, after showing what would change. */
export default function TransferDialog({
  kind,
  issueIds,
  projectId,
  title,
  onClose,
  onDone,
}: {
  kind: "copy" | "move";
  issueIds: string[];
  /** The project on screen. Copies go there unless another is chosen. */
  projectId: string;
  /** The issue's title, when there's only one. */
  title?: string;
  onClose: () => void;
  onDone: (result: TransferResult) => void;
}) {
  const copying = kind === "copy";
  const [projects, setProjects] = useState<{ id: string; key: string; name: string }[] | null>(null);
  const [target, setTarget] = useState<string | null>(copying ? projectId : null);
  const [withChildren, setWithChildren] = useState(!copying);
  const [withAttachments, setWithAttachments] = useState(true);
  const [status, setStatus] = useState(AUTO);
  const [newTitle, setNewTitle] = useState(title ?? "");
  const [values, setValues] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<{ for: string; result: TransferPreview } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true;
    getTransferProjects().then((all) => {
      if (!current) return;
      const offered = copying ? all : all.filter((p) => p.id !== projectId);
      setProjects(offered);
      // Someone who can only read this project can still copy from it.
      setTarget((prev) => (prev && offered.some((p) => p.id === prev) ? prev : null));
    });
    return () => {
      current = false;
    };
  }, [copying, projectId]);

  const wanted = `${target} ${withChildren}`;
  const ids = issueIds.join(" ");
  useEffect(() => {
    if (!target || !projects) return;
    let current = true;
    setError(null);
    previewTransfer(ids.split(" "), target, kind, withChildren).then((res) => {
      if (!current) return;
      if (res.success) setPreview({ for: `${target} ${withChildren}`, result: res });
      else setError(res.error);
    });
    return () => {
      current = false;
    };
  }, [ids, target, projects, kind, withChildren]);

  const ready = preview?.for === wanted ? preview.result : null;
  const shown = ready ?? preview?.result ?? null;
  const unanswered = ready?.missingFields.some((f) => isBlankFieldValue(values[f.id] ?? ""));

  const submit = async () => {
    if (!target || !ready || busy) return;
    setBusy(true);
    setError(null);
    const options = { withChildren, status: status || undefined, values };
    const res = copying
      ? await copyIssues(issueIds, target, { ...options, withAttachments, title: title === undefined ? undefined : newTitle })
      : await moveIssues(issueIds, target, options);
    setBusy(false);
    if (res.success) onDone(res);
    else setError(res.error);
  };

  const issues = (n: number) => `${n} ${n === 1 ? "issue" : "issues"}`;
  const verb = copying ? "Copy" : "Move";
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent
        title={copying ? `Copy ${issues(issueIds.length)}` : `Move ${issues(issueIds.length)} to another project`}
        description={
          copying
            ? "Comments, history, links and logged time stay with the original."
            : "Each issue gets a new key, and links to the old one still open it. Comments, files and history go along."
        }
        footer={
          <>
            <Button onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button variant="primary" loading={busy} disabled={!ready || ready.count === 0 || unanswered || (title !== undefined && copying && !newTitle.trim())} onClick={submit}>
              {ready ? `${verb} ${issues(ready.count)}` : verb}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4 pb-2">
          {title !== undefined && copying && (
            <Field label="Title" required>
              <Input value={newTitle} onChange={(e) => setNewTitle(e.target.value)} />
            </Field>
          )}
          <Field label="Project" required hint={projects?.length === 0 ? "There's no other project where you can create issues." : undefined}>
            <Select
              value={target}
              onChange={(v) => {
                setTarget(v);
                setStatus(AUTO);
              }}
              searchable
              disabled={!projects?.length}
              placeholder={projects ? "Choose a project…" : "Loading…"}
              options={(projects ?? []).map((p) => ({ value: p.id, label: p.name, keywords: p.key, description: p.key }))}
            />
          </Field>

          {shown && target && (
            <>
              <Field label="Status">
                <Select
                  value={status}
                  onChange={setStatus}
                  options={[
                    { value: AUTO, label: copying ? "As for new issues" : "The closest to what each has now" },
                    ...shown.statuses.map((s) => ({ value: s, label: prettifyStatusName(s) })),
                  ]}
                />
              </Field>
              {status === AUTO && shown.statusChanges.length > 0 && (
                <ul className="-mt-2 flex flex-col gap-0.5 text-xs text-ink-2">
                  {shown.statusChanges.map((c) => (
                    <li key={c.from}>
                      {prettifyStatusName(c.from)} becomes {prettifyStatusName(c.to)} ({issues(c.count)})
                    </li>
                  ))}
                </ul>
              )}
              {shown.childCount > 0 && (
                <Checkbox
                  label={`Include the ${shown.childCount === 1 ? "issue" : `${shown.childCount} issues`} beneath ${issueIds.length === 1 ? "it" : "them"}`}
                  checked={withChildren}
                  onChange={(e) => setWithChildren(e.target.checked)}
                />
              )}
              {copying && <Checkbox label="Include attachments" checked={withAttachments} onChange={(e) => setWithAttachments(e.target.checked)} />}
              {shown.missingFields.map((field) => (
                <div key={field.id} role="group" aria-label={field.name} className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium text-ink-2">
                    {field.name}
                    <span className="ml-0.5 text-danger" aria-hidden="true">
                      *
                    </span>
                  </span>
                  <CustomFieldRenderer field={field} value={values[field.id] ?? ""} onChange={(v) => setValues((prev) => ({ ...prev, [field.id]: v }))} />
                  <span className="text-xs text-ink-2">Required in that project. Used for issues that have nothing for it.</span>
                </div>
              ))}
              {shown.leftBehind.length > 0 && (
                <Notes title="Left out, because that project doesn't have it">
                  {shown.leftBehind.map((l) => (
                    <li key={l.what}>
                      {l.what}
                      {shown.count > 1 && ` (${issues(l.count)})`}
                    </li>
                  ))}
                </Notes>
              )}
              {shown.refused.length > 0 && (
                <Notes title={`${issues(shown.refused.length)} can't be ${copying ? "copied" : "moved"}`}>
                  {shown.refused.map((r, i) => (
                    <li key={i}>
                      {r.key !== "?" && `${r.key}: `}
                      {r.error}
                    </li>
                  ))}
                </Notes>
              )}
            </>
          )}
          {error && (
            <p role="alert" className="text-xs text-danger">
              {error}
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Notes({ title, children }: { title: string; children: React.ReactNode[] }) {
  return (
    <div className="rounded-control border border-subtle bg-surface-sunk px-3 py-2 text-xs text-ink-2">
      <p className="font-medium text-ink">{title}</p>
      <ul className="mt-1 flex flex-col gap-0.5">
        {children.slice(0, LISTED)}
        {children.length > LISTED && <li>and {children.length - LISTED} more</li>}
      </ul>
    </div>
  );
}
