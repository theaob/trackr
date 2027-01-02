import type { PriorityLevel } from "@/types";

/** What automation rules are made of. Free of server code, for the settings page. */

export type RuleTrigger = "CREATED" | "STATUS" | "COMPONENT" | "LABEL" | "PR_OPENED" | "PR_MERGED";

/** `to` is one of these, or a person's id. */
export const ASSIGN_COMPONENT_LEAD = "component-lead";
export const ASSIGN_REPORTER = "reporter";
export const ASSIGN_NOBODY = "nobody";

export type RuleAction =
  | { type: "ASSIGN"; to: string }
  | { type: "STATUS"; statusId: string }
  | { type: "PRIORITY"; priority: PriorityLevel }
  | { type: "LABEL"; label: string }
  | { type: "SPRINT" };

export interface RuleInput {
  name: string;
  trigger: RuleTrigger;
  /** The status id, component id or label name it waits for; null is any. */
  triggerValue: string | null;
  /** Only for issues matching this. */
  tql: string | null;
  actions: RuleAction[];
}

export interface AutomationRuleData extends RuleInput {
  id: string;
  enabled: boolean;
  owner: { id: string; name: string } | null;
  runCount: number;
  lastRunAt: string | Date | null;
  lastError: string | null;
}

export const RULE_TRIGGERS: { value: RuleTrigger; label: string; sentence: string }[] = [
  { value: "CREATED", label: "An issue is created", sentence: "an issue is created" },
  { value: "STATUS", label: "An issue's status changes", sentence: "an issue's status changes" },
  { value: "COMPONENT", label: "A component is added to an issue", sentence: "a component is added" },
  { value: "LABEL", label: "A label is added to an issue", sentence: "a label is added" },
  { value: "PR_OPENED", label: "A GitHub pull request is opened", sentence: "a pull request is opened" },
  { value: "PR_MERGED", label: "A GitHub pull request is merged", sentence: "a pull request is merged" },
];

export const RULE_ACTIONS: { value: RuleAction["type"]; label: string }[] = [
  { value: "ASSIGN", label: "Assign it to" },
  { value: "STATUS", label: "Move it to" },
  { value: "PRIORITY", label: "Set its priority to" },
  { value: "LABEL", label: "Add the label" },
  { value: "SPRINT", label: "Add it to the active sprint" },
];

/** Names for the ids a rule holds, as far as they still exist. */
export interface RuleNames {
  status: (id: string) => string | undefined;
  component: (id: string) => string | undefined;
  person: (id: string) => string | undefined;
}

const PRIORITY_NAMES: Record<PriorityLevel, string> = { HIGHEST: "Highest", HIGH: "High", MEDIUM: "Medium", LOW: "Low", LOWEST: "Lowest" };
const GONE = "something that no longer exists";

function describeAction(action: RuleAction, names: RuleNames): string {
  switch (action.type) {
    case "ASSIGN":
      if (action.to === ASSIGN_COMPONENT_LEAD) return "assign it to the component's lead";
      if (action.to === ASSIGN_REPORTER) return "assign it to its reporter";
      if (action.to === ASSIGN_NOBODY) return "unassign it";
      return `assign it to ${names.person(action.to) ?? "someone who has left"}`;
    case "STATUS":
      return `move it to ${names.status(action.statusId) ?? GONE}`;
    case "PRIORITY":
      return `set its priority to ${PRIORITY_NAMES[action.priority]}`;
    case "LABEL":
      return `add the label ${action.label}`;
    case "SPRINT":
      return "add it to the active sprint";
  }
}

/** A rule as a sentence: "When an issue is created, assign it to Sam and add the label triage." */
export function describeRule(rule: Pick<RuleInput, "trigger" | "triggerValue" | "actions">, names: RuleNames): string {
  const { trigger, triggerValue: value } = rule;
  let when = RULE_TRIGGERS.find((t) => t.value === trigger)?.sentence ?? trigger;
  if (value && trigger === "STATUS") when = `an issue moves to ${names.status(value) ?? GONE}`;
  if (value && trigger === "COMPONENT") when = `the component ${names.component(value) ?? GONE} is added`;
  if (value && trigger === "LABEL") when = `the label ${value} is added`;
  const steps = rule.actions.map((a) => describeAction(a, names));
  const last = steps.pop() ?? "do nothing";
  return `When ${when}, ${steps.length ? `${steps.join(", ")} and ` : ""}${last}.`;
}

/** Ready-made starting points for the dialog. */
export const RULE_EXAMPLES: { name: string; rule: Omit<RuleInput, "name" | "actions"> & { actions: RuleAction[] } }[] = [
  {
    name: "Give bugs to the component's lead",
    rule: {
      trigger: "COMPONENT",
      triggerValue: null,
      tql: "type = BUG AND assignee IS EMPTY",
      actions: [{ type: "ASSIGN", to: ASSIGN_COMPONENT_LEAD }],
    },
  },
  {
    name: "Label new bugs for triage",
    rule: { trigger: "CREATED", triggerValue: null, tql: "type = BUG", actions: [{ type: "LABEL", label: "triage" }] },
  },
  {
    name: "Finish issues when their pull request is merged",
    rule: { trigger: "PR_MERGED", triggerValue: null, tql: null, actions: [{ type: "STATUS", statusId: "" }] },
  },
];
