"use client";

import React, { useState } from "react";
import { saveIssueTemplate, type IssueTemplates } from "@/lib/actions/issueTemplates";
import type { IssueType, User } from "@/types";
import IssueDescriptionEditor from "@/components/issues/IssueDescriptionEditor";
import { IssueTypeIcon } from "@/components/common/IssueIcons";
import MarkdownContent from "@/components/common/MarkdownContent";
import { cn } from "@/components/ui/cn";
import { useToast } from "@/components/ui/Toast";
import SaveBar from "./SaveBar";

const TYPES: { value: IssueType; label: string; plural: string }[] = [
  { value: "STORY", label: "Story", plural: "stories" },
  { value: "TASK", label: "Task", plural: "tasks" },
  { value: "BUG", label: "Bug", plural: "bugs" },
  { value: "EPIC", label: "Epic", plural: "epics" },
  { value: "SUBTASK", label: "Subtask", plural: "subtasks" },
];

/** The description that new issues of each type start from. */
export default function TemplatesSettings({
  projectId,
  templates: saved,
  onChange,
  users,
  canManage,
}: {
  projectId: string;
  templates: IssueTemplates;
  onChange: React.Dispatch<React.SetStateAction<IssueTemplates>>;
  users: User[];
  canManage: boolean;
}) {
  const { toast } = useToast();
  const [drafts, setDrafts] = useState(saved);
  const [type, setType] = useState<IssueType>("BUG");
  const [saving, setSaving] = useState(false);

  const text = (from: IssueTemplates, of: IssueType) => from[of] ?? "";
  const changed = TYPES.filter((t) => text(drafts, t.value) !== text(saved, t.value));
  const current = TYPES.find((t) => t.value === type)!;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    for (const t of changed) {
      const res = await saveIssueTemplate(projectId, t.value, text(drafts, t.value));
      if (!res.success) {
        toast({ title: `The ${t.label.toLowerCase()} template couldn't be saved.`, description: res.error, tone: "danger" });
        setSaving(false);
        return;
      }
      onChange((now) => ({ ...now, [t.value]: text(drafts, t.value) }));
    }
    setSaving(false);
    toast({ title: changed.length === 1 ? "Template saved" : "Templates saved", tone: "success" });
  };

  return (
    <form id="settings-templates" onSubmit={save} className="space-y-4">
      <div>
        <h2 className="text-base font-semibold text-ink">Issue templates</h2>
        <p className="mt-0.5 text-xs text-muted">
          A starting description for each type of issue, such as the steps to reproduce a bug. It fills in the Create issue form, where it can be changed.
        </p>
      </div>
      <div role="group" aria-label="Issue type" className="flex flex-wrap gap-1.5">
        {TYPES.map((t) => (
          <button
            key={t.value}
            type="button"
            aria-pressed={type === t.value}
            onClick={() => setType(t.value)}
            className={cn(
              "inline-flex h-8 items-center gap-2 rounded-full border px-3 text-[13px] transition-colors",
              type === t.value ? "border-accent bg-accent-soft font-medium text-accent" : "border-subtle text-ink-2 hover:border-strong hover:text-ink"
            )}
          >
            <span aria-hidden="true">
              <IssueTypeIcon type={t.value} className="h-4 w-4" />
            </span>
            {t.label}
            {text(drafts, t.value).trim() && (
              <>
                <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-accent" />
                <span className="sr-only">(has a template)</span>
              </>
            )}
          </button>
        ))}
      </div>
      {canManage ? (
        <IssueDescriptionEditor
          key={type}
          value={text(drafts, type)}
          onChange={(value) => setDrafts((now) => ({ ...now, [type]: value }))}
          users={users}
          mode="always-edit"
          showSaveButtons={false}
          placeholder={`What new ${current.plural} start with. Leave it empty for no template.`}
          minRows={10}
        />
      ) : text(saved, type) ? (
        <div className="rounded-card border border-subtle p-4">
          <MarkdownContent text={text(saved, type)} users={users} />
        </div>
      ) : (
        <p className="text-xs text-muted">New {current.plural} start empty.</p>
      )}
      <SaveBar dirty={changed.length > 0} saving={saving} form="settings-templates" onDiscard={() => setDrafts(saved)} />
    </form>
  );
}
