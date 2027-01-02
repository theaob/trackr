import { NextRequest, NextResponse } from "next/server";
import { runAsUser } from "@/lib/auth/actingUser";
import { authenticateBearer } from "@/lib/auth/bearer";
import { accessibleProjectIds, listedProjectIds, teamProjectIds } from "@/lib/auth/guards";
import prisma from "@/lib/db";
import type { SessionUser } from "@/lib/auth/publicUser";
import { prepareTql } from "@/lib/tql/prepare";

export const dynamic = "force-dynamic";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

export async function GET(request: NextRequest) {
  const auth = await authenticateBearer(request);
  if (!auth.valid) {
    return NextResponse.json({ error: auth.error }, { status: auth.status, headers: auth.headers });
  }
  return runAsUser(auth.user, () => listIssues(request, auth.user), { projectIds: auth.token.projectIds });
}

async function listIssues(request: NextRequest, user: SessionUser) {
  // A token carries its owner's access and no more: the query is confined to
  // the projects that user belongs to, plus those published to everyone.
  const allowedProjectIds = await accessibleProjectIds(user.id);
  if (allowedProjectIds.length === 0) {
    return NextResponse.json({
      authenticatedUser: {
        id: user.id,
        name: user.name,
        email: user.email,
      },
      count: 0,
      issues: [],
    });
  }

  const { searchParams } = new URL(request.url);
  const tqlParam = searchParams.get("tql");
  const projectKey = searchParams.get("projectKey");
  const limitParam = searchParams.get("limit");
  const limit = limitParam
    ? Math.min(Math.max(parseInt(limitParam, 10) || DEFAULT_LIMIT, 1), MAX_LIMIT)
    : DEFAULT_LIMIT;

  // Archived projects are only searched when the request names them.
  const listedIds = await listedProjectIds(user.id, tqlParam ?? undefined);
  let where: any = { projectId: { in: listedIds } };
  let orderBy: any = { createdAt: "desc" };

  if (tqlParam && tqlParam.trim()) {
    const compiled = await prepareTql(tqlParam, {
      projectIds: listedIds,
      userId: user.id,
      emailMatchProjectIds: Array.from(await teamProjectIds(user.id)),
    });
    if (!compiled.ok) {
      return NextResponse.json({ error: `TQL error: ${compiled.error}` }, { status: 400 });
    }
    where = compiled.where;
    if (compiled.orderBy.length > 0) {
      orderBy = compiled.orderBy;
    }
  } else if (projectKey) {
    const project = await prisma.project.findUnique({
      where: { key: projectKey.toUpperCase() },
      select: { id: true },
    });

    // An inaccessible or unknown key is reported the same way, so the endpoint
    // does not confirm the existence of projects the caller cannot see.
    if (!project || !allowedProjectIds.includes(project.id)) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    where.projectId = project.id;
  }

  const issues = await prisma.issue.findMany({
    where,
    take: limit,
    orderBy,
    select: {
      id: true,
      key: true,
      title: true,
      type: true,
      status: true,
      priority: true,
      storyPoints: true,
      createdAt: true,
      updatedAt: true,
      project: {
        select: {
          id: true,
          name: true,
          key: true,
        },
      },
      assignee: {
        select: {
          id: true,
          name: true,
          email: true,
        },
      },
    },
  });

  // The query also covers published projects, whose issues anyone may read.
  // Their team's email addresses are not public, so an assignee's email is
  // included only for projects the token owner is actually on -- the same rule
  // the web UI applies.
  const teamIds = await teamProjectIds(user.id);
  const visibleIssues = issues.map(({ assignee, ...issue }) => ({
    ...issue,
    assignee:
      assignee && !teamIds.has(issue.project.id)
        ? { id: assignee.id, name: assignee.name }
        : assignee,
  }));

  return NextResponse.json({
    authenticatedUser: {
      id: user.id,
      name: user.name,
      email: user.email,
    },
    count: visibleIssues.length,
    issues: visibleIssues,
  });
}
