"use server";

import prisma from "@/lib/db";
import { publishChange } from "@/lib/live";
import { revalidatePath } from "next/cache";
import { triggerWebhooks } from "@/lib/webhookEvents";
import {
  projectIdForAttachment,
  projectIdForIssue,
  requireOpenProject,
  requireProjectPermission,
  toActionError,
  canModerateProject,
} from "@/lib/auth/guards";
import { DISPLAY_USER_SELECT } from "@/lib/auth/publicUser";
import { MAX_ATTACHMENT_SIZE, sanitizeFileName, formatFileSize } from "@/lib/attachments";
import { deleteAttachmentFile, newStoredName, writeAttachmentFile } from "@/lib/attachmentStorage";

export async function uploadAttachment(issueId: string, formData: FormData) {
  try {
    const projectId = await projectIdForIssue(issueId);
    const { user } = await requireProjectPermission(projectId, "ADD_COMMENT");

    const file = formData.get("file");
    if (!(file instanceof File)) {
      return { success: false, error: "No file provided" };
    }
    if (file.size === 0) {
      return { success: false, error: "The selected file is empty" };
    }
    if (file.size > MAX_ATTACHMENT_SIZE) {
      return {
        success: false,
        error: `File too large. Maximum size is ${formatFileSize(MAX_ATTACHMENT_SIZE)}.`,
      };
    }

    const issue = await prisma.issue.findUnique({
      where: { id: issueId },
      include: { project: true },
    });
    if (!issue) throw new Error("Issue not found");

    const storedName = newStoredName();
    const buffer = Buffer.from(await file.arrayBuffer());
    await writeAttachmentFile(issueId, storedName, buffer);

    const attachment = await prisma.attachment.create({
      data: {
        issueId,
        fileName: sanitizeFileName(file.name || "attachment"),
        storedName,
        mimeType: file.type || "application/octet-stream",
        size: file.size,
        uploadedById: user.id,
      },
      include: { uploadedBy: { select: DISPLAY_USER_SELECT } },
    });

    await prisma.activityLog.create({
      data: {
        issueId,
        userId: user.id,
        action: "ATTACHED",
        field: "attachment",
        newValue: attachment.fileName,
      },
    });

    publishChange(projectId);
    try {
      revalidatePath(`/projects/${issue.project.key}`);
    } catch {}

    triggerWebhooks(
      "attachment:created",
      {
        attachment,
        issue: { id: issue.id, key: issue.key, title: issue.title },
      },
      issue.projectId,
      {
        actor: { id: user.id, name: user.name, email: user.email, avatarUrl: user.avatarUrl },
        issueId: issue.id,
      }
    );

    return { success: true as const, attachment };
  } catch (error) {
    return toActionError(error, "Failed to upload attachment");
  }
}

export async function deleteAttachment(attachmentId: string) {
  try {
    const projectId = await projectIdForAttachment(attachmentId);
    const auth = await requireOpenProject(projectId);
    const { user } = auth;

    const attachment = await prisma.attachment.findUnique({
      where: { id: attachmentId },
      include: { issue: { include: { project: true } } },
    });
    if (!attachment) throw new Error("Attachment not found");

    // An attachment belongs to its uploader; project administrators can moderate.
    if (attachment.uploadedById !== user.id && !(await canModerateProject(auth))) {
      return { success: false, error: "You can only remove attachments you uploaded." };
    }

    await prisma.attachment.delete({ where: { id: attachmentId } });
    await deleteAttachmentFile(attachment.issueId, attachment.storedName);

    publishChange(projectId);
    try {
      revalidatePath(`/projects/${attachment.issue.project.key}`);
    } catch {}

    triggerWebhooks(
      "attachment:deleted",
      {
        attachmentId,
        fileName: attachment.fileName,
        issue: {
          id: attachment.issue.id,
          key: attachment.issue.key,
          title: attachment.issue.title,
        },
      },
      attachment.issue.projectId,
      {
        actor: { id: user.id, name: user.name, email: user.email, avatarUrl: user.avatarUrl },
        issueId: attachment.issue.id,
      }
    );

    return { success: true as const };
  } catch (error) {
    return toActionError(error, "Failed to delete attachment");
  }
}
