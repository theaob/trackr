import crypto from "crypto";
import prisma from "@/lib/db";
import { publishChange } from "@/lib/live";
import { WebhookActor, WebhookChangelogItem, WebhookEvent, WebhookPayload } from "@/types";
import { getCurrentUser } from "@/lib/auth/session";
import { checkWebhookUrl } from "@/lib/webhookUrl";
import { postWebhook } from "@/lib/webhookDelivery";
import { webhookHeaders } from "@/lib/webhookHeaders";
import { nextAttemptAfter } from "@/lib/webhookRetry";
import { issueMatches } from "@/lib/tql/matches";
import { actingRule } from "@/lib/auth/actingUser";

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
// Ones still waiting to be tried again are kept longer, or a busy project
// would lose the very events that retrying is for.
const DELIVERIES_KEPT_PER_WEBHOOK = 100;
const WAITING_KEPT_PER_WEBHOOK = 1000;

async function pruneDeliveries(webhookId: string) {
  try {
    for (const [nextAttemptAt, kept] of [[null, DELIVERIES_KEPT_PER_WEBHOOK], [{ not: null }, WAITING_KEPT_PER_WEBHOOK]] as const) {
      const stale = await prisma.webhookDelivery.findMany({
        where: { webhookId, nextAttemptAt },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: kept,
        select: { id: true },
      });
      if (stale.length > 0) {
        await prisma.webhookDelivery.deleteMany({ where: { id: { in: stale.map((d) => d.id) } } });
      }
    }
  } catch (error) {
    console.error("Failed to prune webhook deliveries:", error);
  }
}

interface WebhookTarget {
  id: string;
  url: string;
  secret: string | null;
}

/** Send a payload once and say how it went. */
async function attempt(webhook: WebhookTarget, event: string, body: string, deliveryId: string) {
  const startTime = Date.now();
  const headers = webhookHeaders(event, deliveryId);
  if (webhook.secret) headers["X-Hub-Signature-256"] = computeHmacSignature(webhook.secret, body);

  let status = 0;
  let responseBody: string | null = null;
  let error: string | null = null;

  // Re-check at delivery time: the host may resolve differently now than it
  // did when the webhook was saved. postWebhook repeats the check on the very
  // address it connects to, which is what actually stops DNS rebinding; this
  // one just gives a clearer error for a URL that's plainly not allowed.
  const urlCheck = await checkWebhookUrl(webhook.url);
  if (!urlCheck.ok) {
    error = urlCheck.error || "Webhook URL is not allowed";
  } else {
    try {
      const res = await postWebhook(webhook.url, body, { headers, timeoutMs: 8000 });
      status = res.status;
      responseBody = res.body.slice(0, 1000); // Truncate to first 1000 chars
    } catch (err: any) {
      error = err?.message || "Request failed";
    }
  }
  return { url: webhook.url, status, success: status >= 200 && status < 300, durationMs: Date.now() - startTime, responseBody, error };
}

/**
 * Deliver a payload and record how it went. With `retry`, one that fails is
 * tried again later (see webhookRetry.ts), under the same delivery id so the
 * receiver can tell it has seen it before.
 */
export async function deliverWebhook(webhook: WebhookTarget, event: WebhookEvent, payload: any, { retry = false }: { retry?: boolean } = {}) {
  return sendDelivery(webhook, event, JSON.stringify(payload), retry);
}

async function sendDelivery(webhook: WebhookTarget, event: string, body: string, retry: boolean) {
  const id = crypto.randomUUID();
  const { url, ...result } = await attempt(webhook, event, body, id);
  try {
    await prisma.webhookDelivery.create({
      data: {
        id,
        webhookId: webhook.id,
        event,
        url,
        ...result,
        requestPayload: body,
        nextAttemptAt: retry && !result.success ? nextAttemptAfter(1) : null,
      },
    });
    await pruneDeliveries(webhook.id);
    return { ...result, deliveryId: id };
  } catch (dbErr) {
    console.error("Failed to log webhook delivery:", dbErr);
    return result;
  }
}

/** Send a past delivery's payload again, as a new delivery. If it works, the old one stops being retried. */
export async function resendDelivery(deliveryId: string) {
  const delivery = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: deliveryId }, include: { webhook: true } });
  const result = await sendDelivery(delivery.webhook, delivery.event, delivery.requestPayload, false);
  if (result.success) await prisma.webhookDelivery.updateMany({ where: { id: deliveryId }, data: { nextAttemptAt: null } });
  return result;
}

const RETRIES_PER_ROUND = 50;
/** Longer than any attempt takes, so a round that overlaps the last one skips what that is sending. */
const CLAIM_MS = 2 * 60_000;
let retrying = false;

/** Try the failed deliveries whose time has come. Never throws. */
export async function retryDueDeliveries(now = new Date()): Promise<void> {
  if (retrying) return;
  retrying = true;
  try {
    const due = await prisma.webhookDelivery.findMany({
      where: { nextAttemptAt: { lte: now } },
      orderBy: { nextAttemptAt: "asc" },
      take: RETRIES_PER_ROUND,
      include: { webhook: true },
    });
    const byWebhook = new Map<string, typeof due>();
    for (const delivery of due) byWebhook.set(delivery.webhookId, [...(byWebhook.get(delivery.webhookId) ?? []), delivery]);
    // In turn for one receiver, which has only just come back; side by side for different ones.
    await Promise.all([...byWebhook.values()].map(async (list) => {
      for (const delivery of list) await retryDelivery(delivery, now);
    }));
  } catch (error) {
    console.error("Failed to retry webhook deliveries:", error);
  } finally {
    retrying = false;
  }
}

async function retryDelivery(
  delivery: { id: string; event: string; requestPayload: string; attempts: number; nextAttemptAt: Date | null; webhook: WebhookTarget & { enabled: boolean } },
  now: Date
) {
  const { id, webhook } = delivery;
  // Paused since: what it missed is dropped, as anything that happens now is.
  const claimed = await prisma.webhookDelivery.updateMany({
    where: { id, nextAttemptAt: delivery.nextAttemptAt },
    data: { nextAttemptAt: webhook.enabled ? new Date(now.getTime() + CLAIM_MS) : null },
  });
  if (claimed.count === 0 || !webhook.enabled) return;
  const attempts = delivery.attempts + 1;
  const result = await attempt(webhook, delivery.event, delivery.requestPayload, id);
  await prisma.webhookDelivery.updateMany({
    where: { id },
    data: { ...result, attempts, nextAttemptAt: result.success ? null : nextAttemptAfter(attempts, now.getTime()) },
  });
}

const RETRY_CHECK_MS = 30_000;
const holder = globalThis as unknown as { __tamamWebhookRetries?: NodeJS.Timeout };

/** Called once when the server starts. */
export function startWebhookRetries(): void {
  if (holder.__tamamWebhookRetries) return;
  holder.__tamamWebhookRetries = setInterval(() => void retryDueDeliveries(), RETRY_CHECK_MS);
  holder.__tamamWebhookRetries.unref();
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
    const result = await issueMatches(jqlFilter, issueId);
    if (!result.ok) {
      // Settings shows a warning on such a webhook. Sending everything instead
      // would pass on issues the filter was written to keep back.
      console.warn("A webhook's TQL filter isn't understood, so nothing is sent:", result.error);
      return false;
    }
    return result.matches;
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
  const rule = actingRule();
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
      ...(rule && { automation: rule.name }),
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
      matchingWebhooks.map((wh) => deliverWebhook(wh, event, payload, { retry: true }))
    ).catch((err) => console.error("Error dispatching webhooks:", err));

    return { dispatched: matchingWebhooks.length };
  } catch (error) {
    console.error("Failed to trigger webhooks:", error);
    return { dispatched: 0 };
  }
}
