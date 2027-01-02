"use client";

import React, { useEffect, useState } from "react";
import type { Component, CustomField, Issue, IssueType, Label, PriorityLevel, Sprint, User, Version, WorkflowStatus } from "@/types";
import CustomFieldRenderer from "@/components/common/CustomFieldRenderer";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { Dialog, DialogContent } from "@/components/ui/Dialog";
import { Input } from "@/components/ui/Field";
import { Select, type SelectOption } from "@/components/ui/Select";
import { hasChanges, type BulkChanges } from "@/lib/bulkIssues";
import { activeUsers } from "@/lib/people";
import { ISSUE_TYPES, PRIORITY_LEVELS } from "@/lib/issueRules";
import { prettifyStatusName } from "@/lib/workflowDisplay";
import { getProjectComponents } from "@/lib/actions/components";
import { getProjectCustomFields } from "@/lib/actions/customFields";
import { getProjectEpics } from "@/lib/actions/issues";
import { getProjectLabels } from "@/lib/actions/labels";
import { getSprintOptions } from "@/lib/actions/sprints";

interface Options {
  sprints: Sprint[];
  epics: Issue[];
  labels: Label[];
  components: Component[];
  customFields: CustomField[];
}

const named = (word: string) => word.charAt(0) + word.slice(1).toLowerCase();
const NONE = "";

/** Changes several fields of the selected issues at once. Only what's ticked changes. */
export default function BulkEditDialog({
  projectId,
  isKanban,
  count,
  statuses,
  users,
  versions,
  onClose,
  onApply,
}: {
  projectId: string;
  isKanban: boolean;
  count: number;
  statuses: Pick<WorkflowStatus, "name">[];
  users: User[];
  /** Ones that still take issues. */
  versions: Version[];
  onClose: () => void;
  onApply: (changes: BulkChanges) => void;
}) {
  const [options, setOptions] = useState<Options | null>(null);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [values, setValues] = useState<Record<string, string>>({});
  const [lists, setLists] = useState<Record<string, string[]>>({});

  useEffect(() => {
    let current = true;
    Promise.all([
      isKanban ? [] : getSprintOptions(projectId),
      getProjectEpics(projectId),
      getProjectLabels(projectId),
      getProjectComponents(projectId),
      getProjectCustomFields(projectId),
    ]).then(([sprints, epics, labels, components, customFields]) => {
      if (current) setOptions({ sprints, epics, labels, components, customFields } as unknown as Options);
    });
    return () => {
      current = false;
    };
  }, [projectId, isKanban]);

  const set = (id: string, value: string) => setValues((prev) => ({ ...prev, [id]: value }));
  const toggleIn = (id: string, item: string) =>
    setLists((prev) => {
      const list = prev[id] ?? [];
      return { ...prev, [id]: list.includes(item) ? list.filter((x) => x !== item) : [...list, item] };
    });

  const select = (id: string, label: string, choices: SelectOption[], searchable = false) => (
    <Select aria-label={label} value={values[id] ?? null} onChange={(v) => set(id, v)} options={choices} searchable={searchable} placeholder="Choose…" />
  );
  const input = (id: string, label: string, props: React.ComponentProps<"input"> = {}) => (
    <Input aria-label={label} value={values[id] ?? ""} onChange={(e) => set(id, e.target.value)} {...props} />
  );
  const many = (id: string, label: string, items: { value: string; label: string }[]) => (
    <div role="group" aria-label={label} className="flex max-h-32 flex-wrap gap-x-4 gap-y-1.5 overflow-y-auto py-1.5">
      {items.map((item) => (
        <Checkbox key={item.value} label={item.label} checked={lists[id]?.includes(item.value) ?? false} onChange={() => toggleIn(id, item.value)} />
      ))}
    </div>
  );

  /** `needed`: these can't be emptied, so a tick without a choice isn't a change yet. */
  const rows: { id: string; label: string; needed?: boolean; list?: boolean; control: React.ReactNode }[] = [
    { id: "status", label: "Status", needed: true, control: select("status", "Status", statuses.map((s) => ({ value: s.name, label: prettifyStatusName(s.name) }))) },
    { id: "type", label: "Type", needed: true, control: select("type", "Type", ISSUE_TYPES.map((t) => ({ value: t, label: named(t) }))) },
    { id: "priority", label: "Priority", needed: true, control: select("priority", "Priority", PRIORITY_LEVELS.map((p) => ({ value: p, label: named(p) }))) },
    {
      id: "assigneeId",
      label: "Assignee",
      needed: true,
      control: select("assigneeId", "Assignee", [{ value: NONE, label: "Unassigned" }, ...activeUsers(users).map((u) => ({ value: u.id, label: u.name }))], true),
    },
  ];
  if (options) {
    const { sprints, epics, labels, components, customFields } = options;
    if (!isKanban) {
      rows.push({
        id: "sprintId",
        label: "Sprint",
        needed: true,
        control: select("sprintId", "Sprint", [{ value: NONE, label: "No sprint" }, ...sprints.map((s) => ({ value: s.id, label: s.name }))]),
      });
    }
    if (versions.length) {
      rows.push({
        id: "versionId",
        label: "Fix version",
        needed: true,
        control: select("versionId", "Fix version", [{ value: NONE, label: "No version" }, ...versions.map((v) => ({ value: v.id, label: v.name }))]),
      });
    }
    if (epics.length) {
      rows.push({
        id: "parentId",
        label: "Parent epic",
        needed: true,
        control: select("parentId", "Parent epic", [{ value: NONE, label: "No parent" }, ...epics.map((e) => ({ value: e.id, label: `${e.key} ${e.title}` }))], true),
      });
    }
    rows.push(
      { id: "storyPoints", label: "Story points", control: input("storyPoints", "Story points", { type: "number", min: 0, step: 1 }) },
      { id: "startDate", label: "Start date", control: input("startDate", "Start date", { type: "date" }) },
      { id: "dueDate", label: "Due date", control: input("dueDate", "Due date", { type: "date" }) },
      { id: "addLabels", label: "Add labels", needed: true, control: input("addLabels", "Add labels", { placeholder: "Separate them with spaces" }) }
    );
    if (labels.length) rows.push({ id: "removeLabels", label: "Remove labels", list: true, control: many("removeLabels", "Remove labels", labels.map((l) => ({ value: l.name, label: l.name }))) });
    if (components.length) {
      const items = components.map((c) => ({ value: c.id, label: c.name }));
      rows.push(
        { id: "addComponents", label: "Add components", list: true, control: many("addComponents", "Add components", items) },
        { id: "removeComponents", label: "Remove components", list: true, control: many("removeComponents", "Remove components", items) }
      );
    }
    for (const field of customFields) {
      const id = `cf:${field.id}`;
      rows.push({
        id,
        label: field.name,
        needed: field.required,
        control: (
          <div role="group" aria-label={field.name}>
            <CustomFieldRenderer field={field} value={values[id] ?? ""} onChange={(v) => set(id, v)} />
          </div>
        ),
      });
    }
  }

  const chosen = rows.filter((r) => ticked.has(r.id));
  const unfinished = chosen.filter((r) =>
    r.list ? !lists[r.id]?.length : r.needed && (r.id === "addLabels" || r.id.startsWith("cf:") ? !values[r.id]?.trim() : values[r.id] === undefined)
  );

  const apply = () => {
    const changes: BulkChanges = { fields: {} };
    for (const { id } of chosen) {
      const value = values[id] ?? "";
      if (id.startsWith("cf:")) changes.customFields = { ...changes.customFields, [id.slice(3)]: value };
      else if (id === "addLabels") changes.addLabels = value.split(/[\s,]+/).filter(Boolean);
      else if (id === "removeLabels" || id === "addComponents" || id === "removeComponents") changes[id] = lists[id];
      else if (id === "storyPoints") changes.fields!.storyPoints = value.trim() ? Number(value) : null;
      else if (id === "status") changes.fields!.status = value;
      else if (id === "type") changes.fields!.type = value as IssueType;
      else if (id === "priority") changes.fields!.priority = value as PriorityLevel;
      else changes.fields![id as "assigneeId" | "sprintId" | "versionId" | "parentId" | "startDate" | "dueDate"] = value || null;
    }
    if (hasChanges(changes)) onApply(changes);
  };

  const fields = `${chosen.length} ${chosen.length === 1 ? "field" : "fields"}`;
  const issues = `${count.toLocaleString()} ${count === 1 ? "issue" : "issues"}`;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        size="lg"
        title={`Edit ${issues}`}
        description="Tick what to change. A date, number or text left empty is cleared."
        footer={
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" disabled={!chosen.length || unfinished.length > 0} onClick={apply}>
              {chosen.length ? `Change ${fields} on ${issues}` : `Change ${issues}`}
            </Button>
          </>
        }
      >
        <ul className="flex flex-col divide-y divide-subtle">
          {rows.map((row) => (
            <li key={row.id} className="grid min-h-11 items-center gap-x-4 gap-y-1 py-1.5 sm:grid-cols-[11rem_1fr]">
              <Checkbox
                label={row.label}
                checked={ticked.has(row.id)}
                onChange={() => {
                  // An untouched checkbox field reads "No", so that's what it means.
                  const field = options?.customFields.find((f) => `cf:${f.id}` === row.id);
                  if (field?.type === "CHECKBOX" && values[row.id] === undefined) set(row.id, "false");
                  setTicked((prev) => {
                    const next = new Set(prev);
                    if (!next.delete(row.id)) next.add(row.id);
                    return next;
                  });
                }}
              />
              {ticked.has(row.id) ? row.control : <span className="hidden text-xs text-ink-2 sm:block">Stays as it is</span>}
            </li>
          ))}
        </ul>
        {!options && (
          <p role="status" className="py-2 text-xs text-ink-2">
            Loading the other fields…
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}
