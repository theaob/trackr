import { getProjectByKey, getProjectUsers } from "@/lib/actions/projects";
import { getProjectComponents } from "@/lib/actions/components";
import { getProjectCustomFields } from "@/lib/actions/customFields";
import { getSprintOptions } from "@/lib/actions/sprints";
import { getProjectVersions } from "@/lib/actions/versions";
import { getProjectWorkflow } from "@/lib/actions/workflows";
import ImportIssues from "@/components/issues/import/ImportIssues";
import { denyPageAccess } from "@/lib/auth/page";
import { activeUsers } from "@/lib/people";
import { takesIssues } from "@/lib/versionRules";
import type { Project, User } from "@/types";

export const dynamic = "force-dynamic";

export default async function ImportIssuesPage({ params }: { params: Promise<{ projectKey: string }> }) {
  const { projectKey } = await params;
  const project = await getProjectByKey(projectKey);
  if (!project) return denyPageAccess(`/projects/${projectKey}/issues/import`);

  const [users, sprints, versions, workflow, components, customFields] = await Promise.all([
    getProjectUsers(project.id),
    getSprintOptions(project.id),
    getProjectVersions(project.id),
    getProjectWorkflow(project.id),
    getProjectComponents(project.id),
    getProjectCustomFields(project.id),
  ]);
  const named = (list: { id: string; name: string }[]) => list.map(({ id, name }) => ({ id, name }));

  return (
    <ImportIssues
      project={project as unknown as Project}
      context={{
        isKanban: project.boardType === "KANBAN",
        statuses: workflow.statuses.map((s) => s.name),
        users: activeUsers(users as unknown as User[]).map((u) => ({ id: u.id, name: u.name, email: u.email })),
        sprints: named(sprints),
        versions: named(versions.filter((v) => takesIssues(v as never))),
        components: named(components),
        customFields: customFields.map((f) => ({ id: f.id, name: f.name, type: f.type, options: f.options, required: f.required })),
      }}
    />
  );
}
