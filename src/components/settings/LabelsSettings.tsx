"use client";

import React, { useState } from "react";
import Link from "next/link";
import { Merge, Pencil, Tag, Trash2 } from "lucide-react";
import { deleteLabel, mergeLabels, renameLabel } from "@/lib/actions/labels";
import { isValidLabelName, normalizeLabelName } from "@/lib/labels";
import { quote } from "@/lib/tql/print";
import { Button, IconButton } from "@/components/ui/Button";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { Dialog, DialogContent } from "@/components/ui/Dialog";
import { Field, Input } from "@/components/ui/Field";
import { Combobox } from "@/components/ui/Select";
import { useToast } from "@/components/ui/Toast";

export interface LabelUsage {
  id: string;
  name: string;
  issueCount: number;
}

const issues = (n: number) => `${n} ${n === 1 ? "issue" : "issues"}`;
/** Queries name labels as text, so nothing can follow a label that changes. */
const QUERIES_NOTE = "Saved views, webhook filters and automation rules that mention it have to be changed by hand.";

/** Every label the project has ever used, and what can be done about the ones it shouldn't have. */
export default function LabelsSettings({
  projectKey,
  labels,
  onChange,
  canManage,
}: {
  projectKey: string;
  labels: LabelUsage[];
  onChange: (labels: LabelUsage[]) => void;
  canManage: boolean;
}) {
  const { toast } = useToast();
  const [confirm, confirmDialog] = useConfirm();
  const [filter, setFilter] = useState("");
  const [renaming, setRenaming] = useState<LabelUsage | null>(null);
  const [merging, setMerging] = useState<LabelUsage | null>(null);

  const shown = labels.filter((l) => l.name.toLowerCase().includes(filter.trim().toLowerCase()));
  const sorted = (list: LabelUsage[]) => [...list].sort((a, b) => a.name.localeCompare(b.name));

  const remove = async (label: LabelUsage) => {
    const ok = await confirm({
      title: `Delete ${label.name}?`,
      description: label.issueCount ? `It's taken off ${issues(label.issueCount)}. ${QUERIES_NOTE}` : "No issue uses it.",
      confirmLabel: "Delete label",
    });
    if (!ok) return;
    const res = await deleteLabel(label.id);
    if (!res.success) return void toast({ title: res.error, tone: "danger" });
    onChange(labels.filter((l) => l.id !== label.id));
    toast({ title: `${label.name} deleted`, tone: "success" });
  };

  return (
    <div className="space-y-4">
      {confirmDialog}
      <div>
        <h2 className="text-base font-semibold text-ink">Labels</h2>
        <p className="mt-0.5 text-xs text-muted">
          Anyone who can edit an issue can add a new label to it. Tidy them up here: fix a name, merge two that mean the same, or delete one.
        </p>
      </div>

      {labels.length === 0 ? (
        <div className="rounded-lg border border-dashed border-subtle bg-page px-4 py-12 text-center">
          <Tag className="mx-auto mb-2 h-8 w-8 text-muted" aria-hidden="true" />
          <h3 className="text-sm font-bold text-ink">No labels yet</h3>
          <p className="mx-auto mt-1 max-w-sm text-xs text-muted">They show up here once someone adds one to an issue.</p>
        </div>
      ) : (
        <>
          {labels.length > 10 && (
            <Input aria-label="Find a label" placeholder="Find a label" value={filter} onChange={(e) => setFilter(e.target.value)} className="max-w-xs" />
          )}
          <div className="overflow-x-auto rounded-lg border border-subtle bg-surface shadow-2xs">
            <table className="min-w-full divide-y divide-subtle text-left text-xs">
              <thead className="bg-page font-semibold text-ink-2">
                <tr>
                  <th className="px-4 py-3">Label</th>
                  <th className="px-4 py-3">Issues</th>
                  {canManage && <th className="px-4 py-3 text-right">Actions</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-subtle text-ink">
                {shown.map((label) => (
                  <tr key={label.id} className="transition-colors hover:bg-page/70">
                    <td className="px-4 py-2 font-semibold">{label.name}</td>
                    <td className="px-4 py-2">
                      {label.issueCount ? (
                        <Link
                          prefetch={false}
                          href={`/projects/${encodeURIComponent(projectKey)}/issues?tql=${encodeURIComponent(
                            `project = ${quote(projectKey)} AND labels = ${quote(label.name)}`
                          )}`}
                          className="text-accent hover:underline"
                          aria-label={`${issues(label.issueCount)} with ${label.name}`}
                        >
                          {label.issueCount}
                        </Link>
                      ) : (
                        <span className="text-muted">Not used</span>
                      )}
                    </td>
                    {canManage && (
                      <td className="px-4 py-2">
                        <span className="flex justify-end gap-1">
                          <IconButton label={`Rename ${label.name}`} icon={<Pencil />} size="sm" onClick={() => setRenaming(label)} />
                          <IconButton
                            label={`Merge ${label.name} into another label`}
                            icon={<Merge />}
                            size="sm"
                            disabled={labels.length < 2}
                            onClick={() => setMerging(label)}
                          />
                          <IconButton label={`Delete ${label.name}`} icon={<Trash2 />} size="sm" onClick={() => remove(label)} />
                        </span>
                      </td>
                    )}
                  </tr>
                ))}
                {shown.length === 0 && (
                  <tr>
                    <td colSpan={canManage ? 3 : 2} className="px-4 py-6 text-center text-muted">
                      No label matches.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}

      {renaming && (
        <RenameDialog
          label={renaming}
          labels={labels}
          onClose={() => setRenaming(null)}
          onRenamed={(name) => {
            onChange(sorted(labels.map((l) => (l.id === renaming.id ? { ...l, name } : l))));
            toast({ title: `${renaming.name} is now ${name}`, tone: "success" });
            setRenaming(null);
          }}
          onMerge={() => {
            setMerging(renaming);
            setRenaming(null);
          }}
        />
      )}
      {merging && (
        <MergeDialog
          label={merging}
          labels={labels}
          onClose={() => setMerging(null)}
          onMerged={(into) => {
            onChange(labels.filter((l) => l.id !== merging.id).map((l) => (l.id === into.id ? into : l)));
            toast({ title: `${merging.name} merged into ${into.name}`, tone: "success" });
            setMerging(null);
          }}
        />
      )}
    </div>
  );
}

function RenameDialog({
  label,
  labels,
  onClose,
  onRenamed,
  onMerge,
}: {
  label: LabelUsage;
  labels: LabelUsage[];
  onClose: () => void;
  onRenamed: (name: string) => void;
  onMerge: () => void;
}) {
  const [name, setName] = useState(label.name);
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const wanted = normalizeLabelName(name);
  const taken = labels.some((l) => l.id !== label.id && l.name === wanted);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (wanted === label.name) return onClose();
    if (!isValidLabelName(wanted)) return setError("Labels can't be empty or contain spaces.");
    setBusy(true);
    const res = await renameLabel(label.id, wanted);
    setBusy(false);
    if (res.success) onRenamed(res.label.name);
    else setError(res.error);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        size="sm"
        title={`Rename ${label.name}`}
        description={label.issueCount ? `It changes on ${issues(label.issueCount)}. ${QUERIES_NOTE}` : undefined}
        footer={
          <>
            <Button onClick={onClose}>Cancel</Button>
            {taken ? (
              <Button variant="primary" onClick={onMerge}>
                Merge instead
              </Button>
            ) : (
              <Button type="submit" form="rename-label" variant="primary" loading={busy}>
                Rename
              </Button>
            )}
          </>
        }
      >
        <form id="rename-label" onSubmit={submit} noValidate>
          <Field label="Name" error={taken ? `There's already a label called "${wanted}".` : error}>
            <Input
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setError(undefined);
              }}
              autoFocus
            />
          </Field>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function MergeDialog({
  label,
  labels,
  onClose,
  onMerged,
}: {
  label: LabelUsage;
  labels: LabelUsage[];
  onClose: () => void;
  onMerged: (into: LabelUsage) => void;
}) {
  const [into, setInto] = useState("");
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!into) return setError("Choose a label.");
    setBusy(true);
    const res = await mergeLabels(label.id, into);
    setBusy(false);
    if (res.success) onMerged(res.label);
    else setError(res.error);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        size="sm"
        title={`Merge ${label.name}`}
        description={`Its ${issues(label.issueCount)} get the label you choose, and ${label.name} is deleted. This can't be undone. ${QUERIES_NOTE}`}
        footer={
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button type="submit" form="merge-label" variant="danger" loading={busy}>
              Merge
            </Button>
          </>
        }
      >
        <form id="merge-label" onSubmit={submit} noValidate>
          <Field label="Merge into" error={error}>
            <Combobox
              value={into}
              onChange={(value) => {
                setInto(value);
                setError(undefined);
              }}
              placeholder="Choose a label"
              options={labels.filter((l) => l.id !== label.id).map((l) => ({ value: l.id, label: l.name }))}
            />
          </Field>
        </form>
      </DialogContent>
    </Dialog>
  );
}
