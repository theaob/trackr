"use client";

import React, { useState } from "react";
import { formatDistanceToNow } from "date-fns";
import { Pencil, Plus, Trash2, X, Zap } from "lucide-react";
import { deleteAutomationRule, saveAutomationRule, setAutomationRuleEnabled } from "@/lib/actions/automation";
import {
  ASSIGN_COMPONENT_LEAD,
  ASSIGN_NOBODY,
  ASSIGN_REPORTER,
  RULE_ACTIONS,
  RULE_EXAMPLES,
  RULE_TRIGGERS,
  describeRule,
  type AutomationRuleData,
  type RuleAction,
  type RuleInput,
  type RuleTrigger,
} from "@/lib/automationRules";
import { activeUsers } from "@/lib/people";
import { prettifyStatusName } from "@/lib/workflowDisplay";
import type { Component, PriorityLevel, Project, User, WorkflowStatus } from "@/types";
import { PriorityIcon } from "@/components/common/IssueIcons";
import UserAvatar from "@/components/common/UserAvatar";
import { Button, IconButton } from "@/components/ui/Button";
import { Switch } from "@/components/ui/Checkbox";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { Dialog, DialogContent } from "@/components/ui/Dialog";
import { Field, Input } from "@/components/ui/Field";
import { Combobox, Select } from "@/components/ui/Select";
import { useToast } from "@/components/ui/Toast";

interface RuleParts {
  project: Project;
  statuses: WorkflowStatus[];
  components: Component[];
  /** The project's people. */
  people: User[];
  labels: string[];
}

const PRIORITIES: { value: PriorityLevel; label: string }[] = [
  { value: "HIGHEST", label: "Highest" },
  { value: "HIGH", label: "High" },
  { value: "MEDIUM", label: "Medium" },
  { value: "LOW", label: "Low" },
  { value: "LOWEST", label: "Lowest" },
];

/** A project's "when this happens, do that" rules. */
export default function AutomationSettings({
  rules,
  onChange: setRules,
  canManage,
  ...parts
}: RuleParts & {
  rules: AutomationRuleData[];
  onChange: React.Dispatch<React.SetStateAction<AutomationRuleData[]>>;
  canManage: boolean;
}) {
  const { project, statuses, components, people } = parts;
  const { toast } = useToast();
  const [confirm, confirmDialog] = useConfirm();
  const [editing, setEditing] = useState<{ id: string | null; input: RuleInput } | null>(null);

  const names = {
    status: (id: string) => {
      const name = statuses.find((s) => s.id === id)?.name;
      return name && prettifyStatusName(name);
    },
    component: (id: string) => components.find((c) => c.id === id)?.name,
    person: (id: string) => people.find((p) => p.id === id)?.name,
  };

  const toggle = async (rule: AutomationRuleData) => {
    const set = (enabled: boolean) => setRules((now) => now.map((r) => (r.id === rule.id ? { ...r, enabled } : r)));
    set(!rule.enabled);
    const res = await setAutomationRuleEnabled(project.id, rule.id, !rule.enabled);
    if (res.success) return;
    set(rule.enabled);
    toast({ title: res.error, tone: "danger" });
  };

  const remove = async (rule: AutomationRuleData) => {
    if (!(await confirm({ title: `Delete ${rule.name}?`, description: "What it has already done stays.", confirmLabel: "Delete rule" }))) return;
    const res = await deleteAutomationRule(project.id, rule.id);
    if (!res.success) return void toast({ title: res.error, tone: "danger" });
    setRules((now) => now.filter((r) => r.id !== rule.id));
    toast({ title: `${rule.name} deleted`, tone: "success" });
  };

  const create = (input: RuleInput = { name: "", trigger: "CREATED", triggerValue: null, tql: null, actions: [{ type: "ASSIGN", to: "" }] }) =>
    setEditing({ id: null, input });

  return (
    <div className="space-y-4">
      {confirmDialog}
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-ink">Automation</h2>
          <p className="mt-0.5 text-xs text-muted">
            Rules that change issues for you. A rule has the permissions of whoever saved it last, keeps to the workflow, and never sets off another rule.
          </p>
        </div>
        {canManage && rules.length > 0 && (
          <Button variant="primary" onClick={() => create()}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            New rule
          </Button>
        )}
      </div>

      {rules.length === 0 ? (
        <div className="rounded-lg border border-dashed border-subtle bg-page px-4 py-10 text-center">
          <Zap className="mx-auto mb-2 h-8 w-8 text-muted" aria-hidden="true" />
          <h3 className="text-sm font-bold text-ink">No rules yet</h3>
          {canManage && (
            <>
              <p className="mx-auto mt-1 max-w-sm text-xs text-muted">Start from one of these, or from nothing.</p>
              <div className="mx-auto mt-4 flex max-w-sm flex-col gap-2">
                {RULE_EXAMPLES.map(({ name, rule }) => (
                  <Button
                    key={name}
                    onClick={() =>
                      create({
                        ...rule,
                        name,
                        // The example's own status is this project's first done one.
                        actions: rule.actions.map((a) =>
                          a.type === "STATUS" ? { ...a, statusId: statuses.find((s) => s.category === "DONE")?.id ?? "" } : a
                        ),
                      })
                    }
                  >
                    {name}
                  </Button>
                ))}
                <Button variant="primary" onClick={() => create()}>
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  New rule
                </Button>
              </div>
            </>
          )}
        </div>
      ) : (
        <ul className="divide-y divide-subtle rounded-lg border border-subtle bg-surface">
          {rules.map((rule) => (
            <li key={rule.id} className="flex items-start gap-3 px-4 py-3">
              <Switch aria-label={`Run ${rule.name}`} checked={rule.enabled} disabled={!canManage} onCheckedChange={() => toggle(rule)} className="mt-0.5" />
              <div className="min-w-0 flex-1 text-xs">
                <p className="text-[13px] font-medium text-ink">{rule.name}</p>
                <p className="mt-0.5 text-ink-2">{describeRule(rule, names)}</p>
                {rule.tql && (
                  <p className="mt-0.5 text-ink-2">
                    Only for issues matching <code className="break-all font-mono text-[11px] text-ink">{rule.tql}</code>
                  </p>
                )}
                <p className="mt-1 text-muted">
                  {rule.lastRunAt
                    ? `Ran ${rule.runCount === 1 ? "once" : `${rule.runCount} times`}, last ${formatDistanceToNow(new Date(rule.lastRunAt), { addSuffix: true })}.`
                    : "Hasn't run yet."}
                  {rule.owner && ` Runs with ${rule.owner.name}'s permissions.`}
                </p>
                {rule.lastError && <p className="mt-1 text-danger">Last time it didn&apos;t work. {rule.lastError}</p>}
              </div>
              {canManage && (
                <span className="flex gap-1">
                  <IconButton
                    label={`Edit ${rule.name}`}
                    size="sm"
                    icon={<Pencil />}
                    onClick={() => {
                      const { name, trigger, triggerValue, tql, actions } = rule;
                      setEditing({ id: rule.id, input: { name, trigger, triggerValue, tql, actions } });
                    }}
                  />
                  <IconButton label={`Delete ${rule.name}`} size="sm" icon={<Trash2 />} onClick={() => remove(rule)} />
                </span>
              )}
            </li>
          ))}
        </ul>
      )}

      {editing && (
        <RuleDialog
          {...parts}
          id={editing.id}
          input={editing.input}
          onClose={() => setEditing(null)}
          onSaved={(rule) => {
            setRules((now) => (editing.id ? now.map((r) => (r.id === rule.id ? rule : r)) : [...now, rule]));
            setEditing(null);
            toast({ title: editing.id ? "Rule saved" : "Rule created", tone: "success" });
          }}
        />
      )}
    </div>
  );
}

const ANY = "any";

function RuleDialog({
  project,
  statuses,
  components,
  people,
  labels,
  id,
  input,
  onClose,
  onSaved,
}: RuleParts & { id: string | null; input: RuleInput; onClose: () => void; onSaved: (rule: AutomationRuleData) => void }) {
  const [rule, setRule] = useState(input);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const change = (next: Partial<RuleInput>) => {
    setRule((now) => ({ ...now, ...next }));
    setError(null);
  };
  const setAction = (index: number, action: RuleAction) => change({ actions: rule.actions.map((a, i) => (i === index ? action : a)) });

  const statusOptions = statuses.map((s) => ({ value: s.id, label: prettifyStatusName(s.name) }));
  const blank = (type: RuleAction["type"]): RuleAction => {
    switch (type) {
      case "ASSIGN":
        return { type, to: "" };
      case "STATUS":
        return { type, statusId: "" };
      case "PRIORITY":
        return { type, priority: "HIGH" };
      case "LABEL":
        return { type, label: "" };
      case "SPRINT":
        return { type };
    }
  };
  const taken = (type: RuleAction["type"]) => type !== "LABEL" && rule.actions.some((a) => a.type === type);
  const kinds = RULE_ACTIONS.filter((a) => a.value !== "SPRINT" || project.boardType !== "KANBAN");
  const next = kinds.find((a) => !taken(a.value))!;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const res = await saveAutomationRule(project.id, id, rule);
    setBusy(false);
    if (res.success) onSaved(res.rule);
    else setError(res.error);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        size="lg"
        title={id ? "Edit rule" : "New rule"}
        footer={
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button type="submit" form="automation-rule" variant="primary" loading={busy}>
              {id ? "Save" : "Create rule"}
            </Button>
          </>
        }
      >
        <form id="automation-rule" onSubmit={submit} noValidate className="space-y-5 pb-2">
          {error && (
            <p role="alert" className="rounded-control bg-danger-soft px-3 py-2 text-xs text-danger">
              {error}
            </p>
          )}
          <Field label="Name" required hint="It's shown in the history of the issues it changes.">
            <Input value={rule.name} onChange={(e) => change({ name: e.target.value })} placeholder="Give bugs to the component's lead" autoFocus />
          </Field>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="When">
              <Select
                value={rule.trigger}
                onChange={(v) => change({ trigger: v as RuleTrigger, triggerValue: null })}
                options={RULE_TRIGGERS.map(({ value, label }) => ({ value, label }))}
              />
            </Field>
            {rule.trigger === "STATUS" && (
              <Field label="To">
                <Select
                  value={rule.triggerValue ?? ANY}
                  onChange={(v) => change({ triggerValue: v === ANY ? null : v })}
                  options={[{ value: ANY, label: "Any status" }, ...statusOptions]}
                />
              </Field>
            )}
            {rule.trigger === "COMPONENT" && (
              <Field label="Component">
                <Select
                  value={rule.triggerValue ?? ANY}
                  onChange={(v) => change({ triggerValue: v === ANY ? null : v })}
                  options={[{ value: ANY, label: "Any component" }, ...components.map((c) => ({ value: c.id, label: c.name }))]}
                />
              </Field>
            )}
            {rule.trigger === "LABEL" && (
              <Field label="Label" hint="Leave empty for any label.">
                <Input list="automation-labels" value={rule.triggerValue ?? ""} onChange={(e) => change({ triggerValue: e.target.value || null })} />
              </Field>
            )}
          </div>
          {rule.trigger.startsWith("PR_") && (
            <p className="text-xs text-muted">This needs the project to be connected to GitHub, under Project settings, GitHub.</p>
          )}

          <Field
            label="Only for issues matching (TQL)"
            hint={
              <>
                Leave empty for every issue. For example: <code className="font-mono">type = BUG AND assignee IS EMPTY</code>
              </>
            }
          >
            <Input className="font-mono text-xs" value={rule.tql ?? ""} onChange={(e) => change({ tql: e.target.value || null })} />
          </Field>

          <fieldset className="space-y-2">
            <legend className="text-xs font-medium text-ink-2">Then</legend>
            {rule.actions.map((action, i) => (
              // eslint-disable-next-line react/no-array-index-key -- two label steps have nothing else to tell them apart
              <div key={i} className="flex items-center gap-2">
                <div className="grid min-w-0 flex-1 grid-cols-1 gap-2 sm:grid-cols-2">
                  <Select
                    aria-label={`Step ${i + 1}`}
                    value={action.type}
                    onChange={(v) => setAction(i, blank(v as RuleAction["type"]))}
                    options={kinds.filter((a) => a.value === action.type || !taken(a.value)).map(({ value, label }) => ({ value, label }))}
                  />
                  {action.type === "ASSIGN" && (
                    <Combobox
                      aria-label="Person"
                      placeholder="Choose who"
                      searchPlaceholder="Find a person…"
                      value={action.to}
                      onChange={(to) => setAction(i, { type: "ASSIGN", to })}
                      options={[
                        ...(rule.trigger === "CREATED" && action.to !== ASSIGN_COMPONENT_LEAD
                          ? []
                          : [{ value: ASSIGN_COMPONENT_LEAD, label: "The component's lead" }]),
                        { value: ASSIGN_REPORTER, label: "Its reporter" },
                        { value: ASSIGN_NOBODY, label: "Nobody" },
                        ...activeUsers(people).map((p) => ({ value: p.id, label: p.name, keywords: p.email, icon: <UserAvatar user={p} size="xs" /> })),
                      ]}
                    />
                  )}
                  {action.type === "STATUS" && (
                    <Select
                      aria-label="Status"
                      placeholder="Choose a status"
                      value={action.statusId}
                      onChange={(statusId) => setAction(i, { type: "STATUS", statusId })}
                      options={statusOptions}
                    />
                  )}
                  {action.type === "PRIORITY" && (
                    <Select
                      aria-label="Priority"
                      value={action.priority}
                      onChange={(v) => setAction(i, { type: "PRIORITY", priority: v as PriorityLevel })}
                      options={PRIORITIES.map((p) => ({ ...p, icon: <PriorityIcon priority={p.value} className="h-4 w-4" /> }))}
                    />
                  )}
                  {action.type === "LABEL" && (
                    <Input
                      aria-label="Label to add"
                      placeholder="triage"
                      list="automation-labels"
                      value={action.label}
                      onChange={(e) => setAction(i, { type: "LABEL", label: e.target.value })}
                    />
                  )}
                </div>
                <IconButton
                  label={`Remove step ${i + 1}`}
                  size="sm"
                  icon={<X />}
                  disabled={rule.actions.length === 1}
                  onClick={() => change({ actions: rule.actions.filter((_, other) => other !== i) })}
                />
              </div>
            ))}
            <Button size="sm" variant="ghost" onClick={() => change({ actions: [...rule.actions, blank(next.value)] })}>
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Add a step
            </Button>
          </fieldset>
          <datalist id="automation-labels">
            {labels.map((l) => (
              <option key={l} value={l} />
            ))}
          </datalist>
        </form>
      </DialogContent>
    </Dialog>
  );
}
