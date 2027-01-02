import { AsyncLocalStorage } from "async_hooks";
import prisma from "@/lib/db";
import { actingRule, runAsUser } from "@/lib/auth/actingUser";
import { PUBLIC_USER_SELECT } from "@/lib/auth/publicUser";
import { getCurrentUser } from "@/lib/auth/session";
import { ASSIGN_COMPONENT_LEAD, ASSIGN_NOBODY, ASSIGN_REPORTER, type RuleAction, type RuleTrigger } from "@/lib/automationRules";
import { issueMatches } from "@/lib/tql/matches";
import { getBacklogStatusNames, getInitialStatusName } from "@/lib/workflow";

/**
 * Running a project's automation rules.
 *
 * A rule acts through the same actions people do, as its owner: it can do what
 * they can, keeps to the workflow, and its changes are recorded, announced and
 * sent to webhooks. What a rule does never sets off another rule, so two of
 * them can't chase each other.
 *
 * Deliberately not a "use server" file: nothing here checks who is asking.
 */

interface RuleEvent {
  projectId: string;
  issueId: string;
  trigger: RuleTrigger;
  /** The new status's name, the component's id or the label's name. */
  value?: string;
}

const quiet = new AsyncLocalStorage<true>();

/** For changes that put things back or bring them in, rather than being news. */
export function withoutRules<T>(work: () => Promise<T>): Promise<T> {
  return quiet.run(true, work);
}

/** Run the rules an event sets off, in the order they were made. Returns whether any ran. Never throws. */
export async function runRules({ projectId, issueId, trigger, value }: RuleEvent): Promise<boolean> {
  if (actingRule() || quiet.getStore()) return false;
  try {
    const rules = await prisma.automationRule.findMany({
      where: { projectId, trigger, enabled: true },
      include: { owner: { select: { ...PUBLIC_USER_SELECT, deactivatedAt: true } } },
      orderBy: { createdAt: "asc" },
    });
    if (rules.length === 0) return false;

    // Rules hold a status's id, so renaming it doesn't break them.
    const wanted =
      trigger === "STATUS" && value
        ? (await prisma.workflowStatus.findFirst({ where: { projectId, name: value }, select: { id: true } }))?.id
        : value;
    const causedById = trigger.startsWith("PR_") ? null : ((await getCurrentUser())?.id ?? null);

    let ran = false;
    for (const rule of rules) {
      if (rule.triggerValue && rule.triggerValue !== wanted) continue;
      let problem: string | null;
      try {
        if (rule.tql) {
          const filter = await issueMatches(rule.tql, issueId);
          if (!filter.ok) throw new RuleError(`Its filter isn't understood: ${filter.error}`);
          if (!filter.matches) continue;
        }
        if (!rule.owner) throw new RuleError("Nobody owns it any more. Save it again to run it with your permissions.");
        const { deactivatedAt, ...owner } = rule.owner;
        if (deactivatedAt) throw new RuleError(`${owner.name}'s account is deactivated. Save the rule again to run it with your permissions.`);
        problem = await runAsUser(owner, () => act(issueId, JSON.parse(rule.actions), trigger === "COMPONENT" ? value : undefined), {
          rule: { name: rule.name, causedById },
        });
        ran = true;
      } catch (error) {
        if (!(error instanceof RuleError)) console.error(`Automation rule "${rule.name}" failed:`, error);
        problem = error instanceof RuleError ? error.message : "Something went wrong.";
      }
      await prisma.automationRule.updateMany({
        where: { id: rule.id },
        data: { lastError: problem, lastRunAt: new Date(), runCount: { increment: 1 } },
      });
    }
    return ran;
  } catch (error) {
    console.error("Failed to run automation rules:", error);
    return false;
  }
}

class RuleError extends Error {}

/** Do each action, even when one before it couldn't be done. Returns what went wrong, if anything. */
async function act(issueId: string, actions: RuleAction[], addedComponentId?: string): Promise<string | null> {
  // The actions run rules themselves, so importing them up top would go round in a circle.
  const [{ updateIssue }, { addIssueLabel }] = await Promise.all([import("@/lib/actions/issues"), import("@/lib/actions/labels")]);
  const problems: string[] = [];
  let key = "";
  for (const action of actions) {
    const issue = await prisma.issue.findUnique({
      where: { id: issueId },
      include: { components: { include: { component: true }, orderBy: { component: { name: "asc" } } } },
    });
    if (!issue) return "The issue was deleted.";
    key = issue.key;
    const { projectId } = issue;
    const change = async (fields: Parameters<typeof updateIssue>[1]) => {
      const res = await updateIssue(issueId, fields);
      if (!res.success) problems.push(res.error ?? "It couldn't be changed.");
    };

    switch (action.type) {
      case "ASSIGN": {
        const components = issue.components.map((c) => c.component);
        const lead = (components.find((c) => c.id === addedComponentId) ?? components.find((c) => c.leadId))?.leadId;
        const to =
          action.to === ASSIGN_COMPONENT_LEAD ? lead : action.to === ASSIGN_REPORTER ? issue.reporterId : action.to === ASSIGN_NOBODY ? null : action.to;
        // A component without a lead leaves the issue as it was.
        if (action.to === ASSIGN_COMPONENT_LEAD && !to) break;
        if (to !== issue.assigneeId) await change({ assigneeId: to });
        break;
      }
      case "STATUS": {
        const status = await prisma.workflowStatus.findFirst({ where: { id: action.statusId, projectId }, select: { name: true } });
        if (!status) problems.push("The status it moves issues to was deleted.");
        else if (status.name !== issue.status) await change({ status: status.name });
        break;
      }
      case "PRIORITY":
        if (action.priority !== issue.priority) await change({ priority: action.priority });
        break;
      case "LABEL": {
        const res = await addIssueLabel(issueId, action.label);
        if (!res.success) problems.push(res.error);
        break;
      }
      case "SPRINT": {
        const sprint = await prisma.sprint.findFirst({ where: { projectId, status: "ACTIVE" }, orderBy: { startDate: "desc" }, select: { id: true } });
        if (!sprint) problems.push("No sprint is active.");
        else if (sprint.id !== issue.sprintId) {
          // As everywhere else: joining a sprint takes an issue out of the backlog.
          const waiting = (await getBacklogStatusNames(projectId)).includes(issue.status);
          await change({ sprintId: sprint.id, ...(waiting && { status: await getInitialStatusName(projectId) }) });
        }
        break;
      }
    }
  }
  return problems.length ? `${key}: ${problems.join(" ")}` : null;
}
