"use server";

import prisma from "@/lib/db";
import { Webhook, WebhookActor, WebhookDelivery, WebhookEvent, WebhookPayload } from "@/types";
import { revalidatePath } from "next/cache";
import {
  AuthError,
  isCurrentUserInstanceAdmin,
  requireInstanceAdmin,
  requireProjectPermission,
  toActionError,
} from "@/lib/auth/guards";
import { getCurrentUser } from "@/lib/auth/session";
import { checkWebhookUrl } from "@/lib/webhookUrl";
import { deliverWebhook, resendDelivery } from "@/lib/webhookEvents";
import { customFieldsIn } from "@/lib/tql/prepare";
import { checkTql } from "@/lib/tql/unsupported";

/**
 * A webhook is administered by the project it belongs to. Instance-wide
 * webhooks (no project) receive events from every project, so they are
 * restricted to instance administrators.
 */
async function requireWebhookAdmin(projectId: string | null | undefined, options: { evenIfArchived?: boolean } = {}) {
  if (projectId) {
    await requireProjectPermission(projectId, "PROJECT_ADMIN", options);
    return;
  }
  await requireInstanceAdmin();
}

async function requireWebhookAdminById(webhookId: string, options: { evenIfArchived?: boolean } = {}) {
  const webhook = await prisma.webhook.findUnique({
    where: { id: webhookId },
    select: { projectId: true },
  });
  if (!webhook) throw new AuthError("Webhook not found.", 404);
  await requireWebhookAdmin(webhook.projectId, options);
  return webhook;
}

/** A project's webhook can name its custom fields; an instance-wide one runs in every project, so any name goes. */
async function checkFilter(tql: string, projectId: string | null) {
  return checkTql(tql, projectId ? await customFieldsIn([projectId]) : undefined);
}

/** The signing secret never leaves the server; only its presence is reported. */
function toClientWebhook(webhook: {
  secret: string | null;
  [key: string]: unknown;
}) {
  const { secret, ...rest } = webhook;
  return { ...rest, secret: null, hasSecret: !!secret } as unknown as Webhook;
}

/**
 * Fetch all webhooks for a project (and global ones)
 */
export async function getProjectWebhooks(projectId?: string): Promise<Webhook[]> {
  try {
    await requireWebhookAdmin(projectId, { evenIfArchived: true });

    // A global webhook's URL is often a secret in itself (a Slack incoming
    // webhook, for one), so a project admin sees only their project's hooks.
    const includeGlobal = !projectId || (await isCurrentUserInstanceAdmin());
    const where: any = projectId
      ? includeGlobal
        ? { OR: [{ projectId }, { projectId: null }] }
        : { projectId }
      : { projectId: null };

    const webhooks = await prisma.webhook.findMany({
      where,
      orderBy: { createdAt: "desc" },
    });
    return webhooks.map(toClientWebhook);
  } catch (error) {
    console.error("Failed to fetch webhooks:", error);
    return [];
  }
}

/**
 * Create a new webhook
 */
export async function createWebhook(data: {
  name: string;
  url: string;
  secret?: string;
  events: WebhookEvent[];
  projectId?: string;
  jqlFilter?: string | null;
}) {
  try {
    const { name, url, secret, events, projectId, jqlFilter } = data;
    await requireWebhookAdmin(projectId);

    if (!name || name.trim() === "") {
      return { success: false, error: "Webhook name is required" };
    }

    const urlCheck = await checkWebhookUrl(url?.trim() || "");
    if (!urlCheck.ok) {
      return { success: false, error: urlCheck.error! };
    }

    if (!events || events.length === 0) {
      return { success: false, error: "Please select at least one event trigger" };
    }

    if (jqlFilter && jqlFilter.trim()) {
      const checked = await checkFilter(jqlFilter.trim(), projectId || null);
      if (!checked.ok) return { success: false, error: `Invalid TQL filter: ${checked.error}` };
    }

    const webhook = await prisma.webhook.create({
      data: {
        name: name.trim(),
        url: url.trim(),
        secret: secret?.trim() || null,
        events: JSON.stringify(events),
        enabled: true,
        projectId: projectId || null,
        jqlFilter: jqlFilter?.trim() || null,
      },
    });

    return { success: true as const, webhook: toClientWebhook(webhook) };
  } catch (error) {
    return toActionError(error, "Failed to create webhook");
  }
}

/**
 * Update a webhook's configuration or status
 */
export async function updateWebhook(
  id: string,
  data: {
    name?: string;
    url?: string;
    secret?: string | null;
    events?: WebhookEvent[];
    enabled?: boolean;
    jqlFilter?: string | null;
  }
) {
  try {
    await requireWebhookAdminById(id);

    const updateData: any = {};
    if (data.name !== undefined) updateData.name = data.name.trim();
    if (data.url !== undefined) {
      const urlCheck = await checkWebhookUrl(data.url.trim());
      if (!urlCheck.ok) {
        return { success: false, error: urlCheck.error! };
      }
      updateData.url = data.url.trim();
    }
    if (data.secret !== undefined) updateData.secret = data.secret ? data.secret.trim() : null;
    if (data.events !== undefined) updateData.events = JSON.stringify(data.events);
    if (data.enabled !== undefined) updateData.enabled = data.enabled;
    if (data.jqlFilter !== undefined) {
      if (data.jqlFilter && data.jqlFilter.trim()) {
        const webhook = await prisma.webhook.findUnique({ where: { id }, select: { projectId: true } });
        const checked = await checkFilter(data.jqlFilter.trim(), webhook?.projectId ?? null);
        if (!checked.ok) return { success: false, error: `Invalid TQL filter: ${checked.error}` };
        updateData.jqlFilter = data.jqlFilter.trim();
      } else {
        updateData.jqlFilter = null;
      }
    }

    const updated = await prisma.webhook.update({
      where: { id },
      data: updateData,
    });

    return { success: true as const, webhook: toClientWebhook(updated) };
  } catch (error) {
    return toActionError(error, "Failed to update webhook");
  }
}

/**
 * Delete a webhook and cascade delete all its deliveries
 */
export async function deleteWebhook(id: string) {
  try {
    await requireWebhookAdminById(id);
    await prisma.webhook.delete({ where: { id } });
    return { success: true as const };
  } catch (error) {
    return toActionError(error, "Failed to delete webhook");
  }
}

/**
 * Fetch delivery history for a webhook
 */
export async function getWebhookDeliveries(webhookId: string): Promise<WebhookDelivery[]> {
  try {
    await requireWebhookAdminById(webhookId, { evenIfArchived: true });

    const deliveries = await prisma.webhookDelivery.findMany({
      where: { webhookId },
      orderBy: { createdAt: "desc" },
      take: 25,
    });
    return deliveries as unknown as WebhookDelivery[];
  } catch (error) {
    console.error("Failed to fetch webhook deliveries:", error);
    return [];
  }
}

/** Send a past delivery again, with the payload it had then. */
export async function resendWebhookDelivery(deliveryId: string) {
  try {
    const delivery = await prisma.webhookDelivery.findUnique({ where: { id: deliveryId }, select: { webhookId: true } });
    if (!delivery) throw new AuthError("Delivery not found.", 404);
    await requireWebhookAdminById(delivery.webhookId);
    const result = await resendDelivery(deliveryId);
    return { success: true as const, delivered: result.success };
  } catch (error) {
    return toActionError(error, "Failed to resend the delivery");
  }
}

/**
 * Validate the TQL query string for webhook filters
 */
export async function validateWebhookJql(query: string): Promise<{ valid: boolean; error?: string }> {
  if (!query || !query.trim()) return { valid: true };
  const checked = checkTql(query.trim());
  return checked.ok ? { valid: true } : { valid: false, error: checked.error };
}

/**
 * Test a webhook with a ping payload
 */
export async function testWebhook(webhookId: string): Promise<{
  success: boolean;
  status: number;
  durationMs: number;
  error?: string | null;
  responseBody?: string | null;
  deliveryId?: string;
}> {
  try {
    await requireWebhookAdminById(webhookId);

    const webhook = await prisma.webhook.findUnique({ where: { id: webhookId } });
    if (!webhook) {
      return { success: false, status: 0, durationMs: 0, error: "Webhook not found" };
    }

    let actor: WebhookActor | null = null;
    try {
      const user = await getCurrentUser();
      if (user) {
        actor = {
          id: user.id,
          name: user.name,
          email: user.email,
          avatarUrl: user.avatarUrl,
        };
      }
    } catch {}

    const testPayload: WebhookPayload = {
      event: "webhook:test",
      timestamp: new Date().toISOString(),
      projectId: webhook.projectId,
      actor,
      changelog: null,
      data: {
        message: "This is a test webhook trigger from Tamam",
        webhookId: webhook.id,
        webhookName: webhook.name,
        jqlFilter: webhook.jqlFilter,
      },
    };

    const result = await deliverWebhook(webhook, "webhook:test", testPayload);
    return result;
  } catch (error: any) {
    if (error instanceof AuthError) {
      return { success: false, status: 0, durationMs: 0, error: error.message };
    }
    console.error("Failed to test webhook:", error);
    return {
      success: false,
      status: 0,
      durationMs: 0,
      error: "Failed to test webhook",
    };
  }
}

