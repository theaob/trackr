"use client";

import React, { useState } from "react";
import { formatDistanceToNow } from "date-fns";
import { Check, Copy, GitPullRequest } from "lucide-react";
import { connectGithub, disconnectGithub, type GithubConnectionInfo } from "@/lib/actions/github";
import { copyText } from "@/lib/copyText";
import { Button } from "@/components/ui/Button";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { Field, Input } from "@/components/ui/Field";
import { useToast } from "@/components/ui/Toast";

/** Connecting the project to GitHub, so that pull requests and commits show on the issues they mention. */
export default function GithubSettings({
  projectId,
  projectKey,
  connection,
  onChange: setConnection,
  canManage,
}: {
  projectId: string;
  projectKey: string;
  connection: GithubConnectionInfo | null;
  onChange: (connection: GithubConnectionInfo | null) => void;
  canManage: boolean;
}) {
  const { toast } = useToast();
  const [confirm, confirmDialog] = useConfirm();
  const [secret, setSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const connect = async () => {
    setBusy(true);
    const res = await connectGithub(projectId);
    setBusy(false);
    if (!res.success) return void toast({ title: res.error, tone: "danger" });
    setConnection(res.connection);
    setSecret(res.secret);
  };

  const renew = async () => {
    const ok = await confirm({
      title: "Make a new secret?",
      description: "The old one stops working straight away. Put the new one in the webhook's settings on GitHub, for every repository that uses it.",
      confirmLabel: "Make a new secret",
    });
    if (ok) await connect();
  };

  const disconnect = async () => {
    const ok = await confirm({
      title: "Disconnect GitHub?",
      description: "New pull requests and commits stop showing on issues. The ones already there stay. Remove the webhook on GitHub too.",
      confirmLabel: "Disconnect",
    });
    if (!ok) return;
    const res = await disconnectGithub(projectId);
    if (!res.success) return void toast({ title: res.error, tone: "danger" });
    setConnection(null);
    setSecret(null);
    toast({ title: "GitHub disconnected", tone: "success" });
  };

  const address = connection ? `${typeof window === "undefined" ? "" : window.location.origin}${connection.path}` : "";

  return (
    <div className="space-y-5">
      {confirmDialog}
      <div>
        <h2 className="text-base font-semibold text-ink">GitHub</h2>
        <p className="mt-0.5 text-xs text-muted">
          Pull requests and commits that mention an issue&apos;s key, such as {projectKey}-1, show on that issue. For pull requests, the title, the
          description and the branch&apos;s name all count.
        </p>
      </div>

      {!connection ? (
        <div className="rounded-lg border border-dashed border-subtle bg-page px-4 py-12 text-center">
          <GitPullRequest className="mx-auto mb-2 h-8 w-8 text-muted" aria-hidden="true" />
          <h3 className="text-sm font-bold text-ink">Not connected</h3>
          <p className="mx-auto mb-4 mt-1 max-w-sm text-xs text-muted">
            You&apos;ll get an address and a secret to add to your repository on GitHub. Tamam has to be reachable from the internet.
          </p>
          {canManage && (
            <Button variant="primary" onClick={connect} loading={busy}>
              Connect GitHub
            </Button>
          )}
        </div>
      ) : (
        <>
          <p role="status" className="flex max-w-2xl items-center gap-2 rounded-card border border-subtle px-3 py-2.5 text-[13px] text-ink">
            <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${connection.lastEventAt ? "bg-success" : "bg-warning"}`} />
            {connection.lastEventAt
              ? `Connected. GitHub last sent something ${formatDistanceToNow(new Date(connection.lastEventAt), { addSuffix: true })}${connection.lastRepo ? `, from ${connection.lastRepo}` : ""}.`
              : "Waiting for GitHub. Nothing has arrived yet."}
          </p>

          <div className="max-w-2xl space-y-4">
            <ol className="list-decimal space-y-1 pl-5 text-[13px] text-ink-2">
              <li>On GitHub, open the repository&apos;s Settings, then Webhooks, and choose Add webhook.</li>
              <li>Paste the address below as the Payload URL, and choose application/json as the content type.</li>
              <li>Paste the secret below.</li>
              <li>Choose Let me select individual events, tick Pull requests and Pushes, and add the webhook.</li>
            </ol>
            <p className="text-xs text-muted">Several repositories can use the same address and secret.</p>
            <CopyField label="Payload URL" value={address} />
            {secret ? (
              <CopyField label="Secret" value={secret} hint="Copy it now. You won't be able to see it again." />
            ) : (
              canManage && <p className="text-xs text-muted">The secret was shown when GitHub was connected. If it&apos;s lost, make a new one.</p>
            )}
            {canManage && (
              <div className="flex gap-2">
                <Button onClick={renew} loading={busy}>
                  Make a new secret
                </Button>
                <Button variant="ghost" onClick={disconnect}>
                  Disconnect
                </Button>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function CopyField({ label, value, hint }: { label: string; value: string; hint?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!(await copyText(value))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 2500);
  };
  return (
    <div className="flex items-start gap-2">
      <Field label={label} hint={hint} className="min-w-0 flex-1">
        <Input readOnly value={value} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} suppressHydrationWarning />
      </Field>
      <Button className="mt-[22px]" onClick={copy} aria-label={`Copy: ${label}`}>
        {copied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}
