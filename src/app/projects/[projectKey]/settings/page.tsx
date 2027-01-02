import React from "react";
import { notFound } from "next/navigation";
import { getProjectByKey, getAllUsers } from "@/lib/actions/projects";
import { getProjectCustomFields } from "@/lib/actions/customFields";
import { getProjectComponents } from "@/lib/actions/components";
import { getAutomationRules } from "@/lib/actions/automation";
import { getGithubConnection } from "@/lib/actions/github";
import { getIssueTemplates } from "@/lib/actions/issueTemplates";
import { getLabelUsage } from "@/lib/actions/labels";
import { getProjectWebhooks } from "@/lib/actions/webhooks";
import { getProjectMembers, getProjectCustomRoles } from "@/lib/actions/access";
import { getProjectWorkflow } from "@/lib/actions/workflows";
import ProjectSettingsView from "@/components/settings/ProjectSettingsView";
import { requirePageUser } from "@/lib/auth/page";

export const dynamic = "force-dynamic";

interface PageProps {
  params: Promise<{ projectKey: string }>;
  searchParams: Promise<{ section?: string }>;
}

export default async function SettingsPage({ params, searchParams }: PageProps) {
  const { projectKey } = await params;
  const { section } = await searchParams;
  await requirePageUser(`/projects/${projectKey}/settings`);

  const project = await getProjectByKey(projectKey);
  if (!project) notFound();

  const [users, customFields, components, labels, webhooks, members, workflow, customRoles, templates, rules, github] = await Promise.all([
    // The full directory here, because this is where members are invited.
    getAllUsers(),
    getProjectCustomFields(project.id),
    getProjectComponents(project.id),
    getLabelUsage(project.id),
    // Returns [] for non-administrators; the tab is hidden for them anyway.
    getProjectWebhooks(project.id),
    getProjectMembers(project.id),
    getProjectWorkflow(project.id),
    getProjectCustomRoles(project.id),
    getIssueTemplates(project.id),
    // Nothing for non-administrators, like the webhooks.
    getAutomationRules(project.id),
    getGithubConnection(project.id),
  ]);

  return (
    <ProjectSettingsView
      project={project as any}
      users={users as any}
      initialCustomFields={customFields as any}
      initialComponents={components as any}
      initialLabels={labels}
      initialWebhooks={webhooks as any}
      initialMembers={members as any}
      initialCustomRoles={customRoles as any}
      initialWorkflowStatuses={workflow.statuses as any}
      initialWorkflowTransitions={workflow.transitions as any}
      initialTemplates={templates}
      initialRules={rules}
      initialGithub={github}
      initialSection={section}
    />
  );
}
