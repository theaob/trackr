"use server";

import prisma from "@/lib/db";
import { AuthError, requireProjectPermission, toActionError } from "@/lib/auth/guards";
import {
  ASSIGN_COMPONENT_LEAD,
  ASSIGN_NOBODY,
  ASSIGN_REPORTER,
  RULE_TRIGGERS,
  type AutomationRuleData,
  type RuleAction,
  type RuleInput,
  type RuleTrigger,
} from "@/lib/automationRules";
import { PRIORITY_LEVELS } from "@/lib/issueRules";
import { isValidLabelName, normalizeLabelName } from "@/lib/labels";
import { customFieldsIn } from "@/lib/tql/prepare";
import { checkTql } from "@/lib/tql/unsupported";

/** Setting up a project's automation rules. Running them is src/lib/automation.ts. */

const MAX_RULES = 50;
const WITH_OWNER = { owner: { select: { id: true, name: true } } } as const;

function toRule(row: {
  id: string;
  name: string;
  enabled: boolean;
  trigger: string;
  triggerValue: string | null;
  tql: string | null;
  actions: string;
  owner: { id: string; name: string } | null;
  runCount: number;
  lastRunAt: Date | null;
  lastError: string | null;
}): AutomationRuleData {
  const { id, name, enabled, triggerValue, tql, owner, runCount, lastRunAt, lastError } = row;
  return { id, name, enabled, trigger: row.trigger as RuleTrigger, triggerValue, tql, actions: JSON.parse(row.actions), owner, runCount, lastRunAt, lastError };
}

export async function getAutomationRules(projectId: string): Promise<AutomationRuleData[]> {
  try {
    await requireProjectPermission(projectId, "PROJECT_ADMIN", { evenIfArchived: true });
    const rules = await prisma.automationRule.findMany({ where: { projectId }, include: WITH_OWNER, orderBy: { createdAt: "asc" } });
    return rules.map(toRule);
  } catch (error) {
    if (!(error instanceof AuthError)) console.error("Failed to fetch automation rules:", error);
    return [];
  }
}

/** A rule that can be saved, or why it can't. */
async function checkRule(projectId: string, input: RuleInput): Promise<{ data: { name: string; trigger: string; triggerValue: string | null; tql: string | null; actions: string } } | { error: string }> {
  const name = input.name?.trim();
  if (!name) return { error: "Give the rule a name." };
  const { trigger } = input;
  if (!RULE_TRIGGERS.some((t) => t.value === trigger)) return { error: "Choose what sets the rule off." };

  const ownStatus = async (id: string) => (await prisma.workflowStatus.count({ where: { id, projectId } })) > 0;
  let triggerValue = (["STATUS", "COMPONENT", "LABEL"].includes(trigger) && input.triggerValue) || null;
  if (triggerValue && trigger === "STATUS" && !(await ownStatus(triggerValue))) return { error: "That status isn't in this project." };
  if (triggerValue && trigger === "COMPONENT" && !(await prisma.component.count({ where: { id: triggerValue, projectId } }))) {
    return { error: "That component isn't in this project." };
  }
  if (triggerValue && trigger === "LABEL") {
    triggerValue = normalizeLabelName(triggerValue);
    if (!isValidLabelName(triggerValue)) return { error: "Labels can't contain spaces." };
  }

  const tql = input.tql?.trim() || null;
  if (tql) {
    const checked = checkTql(tql, await customFieldsIn([projectId]));
    if (!checked.ok) return { error: `The filter isn't understood: ${checked.error}` };
  }

  const project = await prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { leadId: true, boardType: true } });
  const actions: RuleAction[] = [];
  for (const action of Array.isArray(input.actions) ? input.actions : []) {
    if (actions.some((a) => a.type === action.type && a.type !== "LABEL")) return { error: "The rule does the same thing twice." };
    switch (action.type) {
      case "ASSIGN": {
        const { to } = action;
        if (!to) return { error: "Choose who to assign issues to." };
        if (to === ASSIGN_COMPONENT_LEAD && trigger === "CREATED") {
          return { error: "A new issue has no component yet. To give it to the component's lead, start the rule when a component is added." };
        }
        const person = ![ASSIGN_COMPONENT_LEAD, ASSIGN_REPORTER, ASSIGN_NOBODY].includes(to);
        if (person && to !== project.leadId && !(await prisma.projectMember.count({ where: { projectId, userId: to } }))) {
          return { error: "That person isn't a member of this project." };
        }
        actions.push({ type: "ASSIGN", to });
        break;
      }
      case "STATUS":
        if (!action.statusId) return { error: "Choose the status to move issues to." };
        if (!(await ownStatus(action.statusId))) return { error: "That status isn't in this project." };
        actions.push({ type: "STATUS", statusId: action.statusId });
        break;
      case "PRIORITY":
        if (!PRIORITY_LEVELS.includes(action.priority)) return { error: "Choose a priority." };
        actions.push({ type: "PRIORITY", priority: action.priority });
        break;
      case "LABEL": {
        const label = normalizeLabelName(action.label ?? "");
        if (!isValidLabelName(label)) return { error: "Give the label to add, without spaces." };
        actions.push({ type: "LABEL", label });
        break;
      }
      case "SPRINT":
        if (project.boardType === "KANBAN") return { error: "Kanban projects do not use sprints." };
        actions.push({ type: "SPRINT" });
        break;
      default:
        return { error: "Choose what the rule does." };
    }
  }
  if (actions.length === 0) return { error: "Choose what the rule does." };
  return { data: { name, trigger, triggerValue, tql, actions: JSON.stringify(actions) } };
}

/** Add a rule, or change the one with this id. Whoever saves it becomes its owner: it runs with their permissions. */
export async function saveAutomationRule(projectId: string, ruleId: string | null, input: RuleInput) {
  try {
    const { user } = await requireProjectPermission(projectId, "PROJECT_ADMIN");
    const checked = await checkRule(projectId, input);
    if ("error" in checked) return { success: false as const, error: checked.error };
    const data = { ...checked.data, ownerId: user.id, lastError: null };
    if (ruleId) {
      const { count } = await prisma.automationRule.updateMany({ where: { id: ruleId, projectId }, data });
      if (!count) return { success: false as const, error: "That rule was deleted." };
    } else if ((await prisma.automationRule.count({ where: { projectId } })) >= MAX_RULES) {
      return { success: false as const, error: `A project can have ${MAX_RULES} rules.` };
    }
    const rule = ruleId
      ? await prisma.automationRule.findUniqueOrThrow({ where: { id: ruleId }, include: WITH_OWNER })
      : await prisma.automationRule.create({ data: { ...data, projectId }, include: WITH_OWNER });
    return { success: true as const, rule: toRule(rule) };
  } catch (error) {
    return toActionError(error, "Failed to save the rule");
  }
}

export async function setAutomationRuleEnabled(projectId: string, ruleId: string, enabled: boolean) {
  try {
    await requireProjectPermission(projectId, "PROJECT_ADMIN");
    await prisma.automationRule.updateMany({ where: { id: ruleId, projectId }, data: { enabled } });
    return { success: true as const };
  } catch (error) {
    return toActionError(error, "Failed to change the rule");
  }
}

export async function deleteAutomationRule(projectId: string, ruleId: string) {
  try {
    await requireProjectPermission(projectId, "PROJECT_ADMIN");
    await prisma.automationRule.deleteMany({ where: { id: ruleId, projectId } });
    return { success: true as const };
  } catch (error) {
    return toActionError(error, "Failed to delete the rule");
  }
}
