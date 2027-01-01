"use client";

import { useMemo } from "react";
import { Project, ProjectMember, ProjectRole, CustomRole } from "@/types";
import { useCurrentUser } from "@/context/UserContext";
import {
  resolveUserProjectRole,
  hasPermission,
  getRoleBadgeConfig,
} from "@/lib/permissions";

export function useProjectPermissions(
  project?: Project | null,
  members?: ProjectMember[] | null,
  customRoles?: CustomRole[] | null
) {
  const { currentUser } = useCurrentUser();
  const allCustomRoles = useMemo(
    () => customRoles || project?.customRoles || [],
    [customRoles, project?.customRoles]
  );

  const role: ProjectRole | null = useMemo(() => {
    return resolveUserProjectRole(currentUser?.id, project, members);
  }, [currentUser?.id, project, members]);

  const permissions = useMemo(() => {
    const isLead = !!(project?.leadId && currentUser?.id === project.leadId);
    const isAdmin = role === "ADMIN" || isLead;
    const isMember = role === "MEMBER";
    const isViewer = role === "VIEWER" && !isLead;
    const canViewProject = isAdmin || hasPermission(role, "VIEW_PROJECT", allCustomRoles);
    const canManageProject = isAdmin || hasPermission(role, "PROJECT_ADMIN", allCustomRoles);
    const roleConfig = getRoleBadgeConfig(role, allCustomRoles);

    // Archived: everything is readable and nothing can change, whatever the
    // role. Mirrors checkProjectPermission on the server.
    if (project?.archivedAt) {
      return {
        role,
        roleConfig,
        isArchived: true,
        canRestore: canManageProject,
        isLead,
        isAdmin: false,
        isMember,
        isViewer,
        canViewProject,
        canManageProject: false,
        canModerate: false,
        canManageAccess: false,
        canManageSprints: false,
        canManageVersions: false,
        canCreateIssue: false,
        canEditIssue: false,
        canDeleteIssue: false,
        canMoveIssue: false,
        canAddComment: false,
      };
    }

    return {
      role,
      roleConfig,
      isArchived: false,
      canRestore: false,
      isLead,
      isAdmin,
      isMember,
      isViewer,
      canViewProject,
      canManageProject,
      // May edit or delete other people's issues, comments, attachments and
      // logged work. Mirrors canModerateProject on the server.
      canModerate: canManageProject,
      canManageAccess: isAdmin || hasPermission(role, "MANAGE_ACCESS", allCustomRoles),
      canManageSprints: isAdmin || hasPermission(role, "MANAGE_SPRINTS", allCustomRoles),
      canManageVersions: isAdmin || hasPermission(role, "MANAGE_VERSIONS", allCustomRoles),
      canCreateIssue: isAdmin || hasPermission(role, "CREATE_ISSUE", allCustomRoles),
      canEditIssue: isAdmin || hasPermission(role, "EDIT_ISSUE", allCustomRoles),
      canDeleteIssue: isAdmin || hasPermission(role, "DELETE_ISSUE", allCustomRoles),
      canMoveIssue: isAdmin || hasPermission(role, "MOVE_ISSUE", allCustomRoles),
      canAddComment: isAdmin || hasPermission(role, "ADD_COMMENT", allCustomRoles),
    };
  }, [role, project?.leadId, project?.archivedAt, currentUser?.id, allCustomRoles]);

  return permissions;
}
