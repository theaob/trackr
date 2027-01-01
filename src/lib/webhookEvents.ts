import crypto from "crypto";
import prisma from "@/lib/db";
import { publishChange } from "@/lib/live";
import { WebhookActor, WebhookChangelogItem, WebhookEvent, WebhookPayload } from "@/types";
import { getCurrentUser } from "@/lib/auth/session";
import { checkWebhookUrl } from "@/lib/webhookUrl";
import { postWebhook } from "@/lib/webhookDelivery";
import { webhookHeaders } from "@/lib/webhookHeaders";
import { prepareTql } from "@/lib/tql/prepare";

/**
 * Sending webhook events.
 *
 * Deliberately not a server action file: everything exported from one of those
 * can be called over HTTP by anyone, signed in or not. This signs whatever it
 * is given with the webhook's secret, so only server code may reach it.
 */

/**
 * Calculate HMAC SHA-256 signature for payload
 */
function computeHmacSignature(secret: string, payload: string): string {
  return "sha256=" + crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

// Each delivery stores its full payload; keep enough history to debug a
// receiver without letting the table grow with every issue change forever.
const DELIVERIES_KEPT_PER_WEBHOOK = 100;

async function pruneDeliveries(webhookId: string) {
  try {
    const stale = await prisma.webhookDelivery.findMany({
      where: { webhookId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: DELIVERIES_KEPT_PER_WEBHOOK,
      select: { id: true },
    });
    if (stale.length > 0) {
      await prisma.webhookDelivery.deleteMany({ where: { id: { in: stale.map((d) => d.id) } } });
    }
  } catch (error) {
    console.error("Failed to prune webhook deliveries:", error);
  }
}

/**
 * Internal worker to deliver a single webhook request and record the delivery log
 */
export async function deliverWebhook(
  webhook: { id: string; url: string; secret: string | null },
  event: WebhookEvent,
  payload: any
) {
  const startTime = Date.now();
  const payloadString = JSON.stringify(payload);

  const deliveryId = crypto.randomUUID();
  const headers = webhookHeaders(event, deliveryId);

  if (webhook.secret) {
    headers["X-Hub-Signature-256"] = computeHmacSignature(webhook.secret, payloadString);
  }

  let status = 0;
  let responseBody: string | null = null;
  let errorMsg: string | null = null;

  // Re-check at delivery time: the host may resolve differently now than it
  // did when the webhook was saved. postWebhook repeats the check on the very
  // address it connects to, which is what actually stops DNS rebinding; this
  // one just gives a clearer error for a URL that's plainly not allowed.
  const urlCheck = await checkWebhookUrl(webhook.url);

  if (!urlCheck.ok) {
    errorMsg = urlCheck.error || "Webhook URL is not allowed";
  } else {
    try {
      const res = await postWebhook(webhook.url, payloadString, { headers, timeoutMs: 8000 });
      status = res.status;
      responseBody = res.body.slice(0, 1000); // Truncate to first 1000 chars
    } catch (err: any) {
      errorMsg = err?.message || "Request failed";
    }
  }

  const durationMs = Date.now() - startTime;
  const isSuccess = status >= 200 && status < 300;

  try {
    const delivery = await prisma.webhookDelivery.create({
      data: {
        webhookId: webhook.id,
        event,
        url: webhook.url,
        status,
        success: isSuccess,
        durationMs,
        requestPayload: payloadString,
        responseBody,
        error: errorMsg,
      },
    });

    await pruneDeliveries(webhook.id);

    return {
      success: isSuccess,
      status,
      durationMs,
      error: errorMsg,
      responseBody,
      deliveryId: delivery.id,
    };
  } catch (dbErr) {
    console.error("Failed to log webhook delivery:", dbErr);
    return {
      success: isSuccess,
      status,
      durationMs,
      error: errorMsg,
      responseBody,
    };
  }
}

/**
 * Helper to test if an issue event matches a webhook's TQL filter.
 */
async function matchesJqlFilter(
  jqlFilter: string | null | undefined,
  event: WebhookEvent,
  issueId: string | null | undefined,
  projectId?: string | null
): Promise<boolean> {
  if (!jqlFilter || !jqlFilter.trim()) return true;

  // TQL filters only apply to issue-related events
  const isIssueRelated =
    event.startsWith("issue:") ||
    event.startsWith("comment:") ||
    event.startsWith("attachment:") ||
    event.startsWith("worklog:");

  if (!isIssueRelated) {
    return true;
  }

  // Issue was deleted, cannot evaluate post-delete in DB
  if (event === "issue:deleted") {
    return true;
  }

  if (!issueId) {
    return true;
  }

  try {
    // Evaluated in the issue's own project: an instance-wide webhook has none.
    const issue = await prisma.issue.findUnique({ where: { id: issueId }, select: { projectId: true } });
    if (!issue) return true;
    const compiled = await prepareTql(jqlFilter, { projectIds: [issue.projectId] });
    if (!compiled.ok) {
      // Settings shows a warning on such a webhook. Sending everything instead
      // would pass on issues the filter was written to keep back.
      console.warn("A webhook's TQL filter isn't understood, so nothing is sent:", compiled.error);
      return false;
    }

    const match = await prisma.issue.findFirst({
      where: {
        AND: [{ id: issueId }, compiled.where],
      },
      select: { id: true },
    });

    return !!match;
  } catch (err) {
    console.warn("Failed to evaluate TQL filter on webhook:", err);
    return false;
  }
}

export interface TriggerWebhookOptions {
  actor?: WebhookActor | null;
  changelog?: WebhookChangelogItem[] | null;
  issueId?: string | null;
}

/**
 * Trigger webhooks for a specific event across matching enabled webhooks.
 * Executes asynchronously without blocking the caller.
 */
export async function triggerWebhooks(
  event: WebhookEvent,
  data: any,
  projectId?: string | null,
  options?: TriggerWebhookOptions
) {
  if (projectId) publishChange(projectId);
  try {
    const where: any = {
      enabled: true,
      ...(projectId ? { OR: [{ projectId }, { projectId: null }] } : {}),
    };

    const webhooks = await prisma.webhook.findMany({ where });

    const targetIssueId =
      options?.issueId ||
      (data?.id && event.startsWith("issue:") ? data.id : undefined) ||
      (data?.issue?.id ? data.issue.id : undefined) ||
      data?.issueId ||
      undefined;

    let actor = options?.actor;
    if (!actor) {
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
    }

    const payload: WebhookPayload = {
      event,
      timestamp: new Date().toISOString(),
      projectId: projectId || null,
      actor: actor || null,
      changelog: options?.changelog || null,
      data,
    };

    // Filter webhooks that subscribe to this event
    const subscribedWebhooks = webhooks.filter((wh) => {
      try {
        const events: string[] = JSON.parse(wh.events);
        return events.includes(event);
      } catch {
        return false;
      }
    });

    // Check TQL filters for subscribed webhooks
    const filterResults = await Promise.all(
      subscribedWebhooks.map(async (wh) => ({
        wh,
        matches: await matchesJqlFilter(wh.jqlFilter, event, targetIssueId, wh.projectId || projectId),
      }))
    );
    const matchingWebhooks = filterResults.filter((r) => r.matches).map((r) => r.wh);

    // Fire deliveries in parallel (unawaited to avoid blocking response)
    Promise.allSettled(
      matchingWebhooks.map((wh) => deliverWebhook(wh, event, payload))
    ).catch((err) => console.error("Error dispatching webhooks:", err));

    return { dispatched: matchingWebhooks.length };
  } catch (error) {
    console.error("Failed to trigger webhooks:", error);
    return { dispatched: 0 };
  }
}
