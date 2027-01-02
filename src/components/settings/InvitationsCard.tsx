"use client";

import React, { useCallback, useEffect, useState } from "react";
import { UserPlus } from "lucide-react";
import { createInvitation, getInvitations, revokeInvitation, type InvitedRole } from "@/lib/actions/invitations";
import CopyLink from "@/components/common/CopyLink";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { Dialog, DialogContent } from "@/components/ui/Dialog";
import { Field, Input } from "@/components/ui/Field";
import { Select } from "@/components/ui/Select";
import { useToast } from "@/components/ui/Toast";

type Loaded = Extract<Awaited<ReturnType<typeof getInvitations>>, { success: true }>;
type Invitation = Loaded["invitations"][number];

const ROLES: { value: InvitedRole; label: string }[] = [
  { value: "MEMBER", label: "Member" },
  { value: "ADMIN", label: "Administrator" },
  { value: "VIEWER", label: "Viewer" },
];

/** Invite people to create an account, and see who hasn't yet. */
export default function InvitationsCard() {
  const { toast } = useToast();
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The one being replaced, or "new".
  const [inviting, setInviting] = useState<Invitation | "new" | null>(null);

  const load = useCallback(async () => {
    const res = await getInvitations();
    if (res.success) setData(res);
    else setError(res.error);
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const withdraw = async (invitation: Invitation) => {
    const res = await revokeInvitation(invitation.id);
    toast(
      res.success
        ? { title: `The invitation for ${invitation.email} no longer works`, tone: "success" }
        : { title: res.error, tone: "danger" }
    );
    await load();
  };

  return (
    <section aria-labelledby="invitations" className="rounded-card border border-subtle bg-surface p-5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 id="invitations" className="text-sm font-bold text-ink">
            Invitations
          </h3>
          <p className="mt-1 text-xs leading-relaxed text-ink-2">
            A link lets one person create an account, even while account creation is turned off. It works once, for 7 days.
          </p>
        </div>
        <Button onClick={() => setInviting("new")} disabled={!data}>
          <UserPlus className="h-3.5 w-3.5" aria-hidden="true" />
          Invite someone
        </Button>
      </div>
      {error && (
        <p role="alert" className="mt-3 text-xs text-danger">
          {error}
        </p>
      )}
      {data && data.invitations.length > 0 && (
        <ul aria-label="Open invitations" className="mt-4 divide-y divide-subtle border-t border-subtle">
          {data.invitations.map((invitation) => {
            const expires = new Date(invitation.expiresAt);
            const expired = expires <= new Date();
            return (
              <li key={invitation.id} className="flex items-center justify-between gap-3 py-2.5 last:pb-0">
                <div className="min-w-0">
                  <p className="truncate text-[13px] font-medium text-ink">{invitation.email}</p>
                  <p className="text-xs text-ink-2">
                    {invitation.project ? `${invitation.project.name}, ${ROLES.find((r) => r.value === invitation.projectRole)?.label.toLowerCase()}. ` : ""}
                    {expired ? "Expired" : "Works until"} {expires.toLocaleDateString(undefined, { dateStyle: "medium" })}
                  </p>
                </div>
                <span className="flex shrink-0 gap-2">
                  <Button size="sm" onClick={() => setInviting(invitation)} aria-label={`New link for ${invitation.email}`}>
                    New link
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => withdraw(invitation)} aria-label={`Withdraw the invitation for ${invitation.email}`}>
                    Withdraw
                  </Button>
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {inviting && data && (
        <InviteDialog
          projects={data.projects}
          emailIsOn={data.emailIsOn}
          again={inviting === "new" ? null : inviting}
          onClose={() => setInviting(null)}
          onInvited={load}
        />
      )}
    </section>
  );
}

function InviteDialog({
  projects,
  emailIsOn,
  again,
  onClose,
  onInvited,
}: {
  projects: Loaded["projects"];
  emailIsOn: boolean;
  again: Invitation | null;
  onClose: () => void;
  onInvited: () => void;
}) {
  const [email, setEmail] = useState(again?.email ?? "");
  const [projectId, setProjectId] = useState(projects.find((p) => p.id === again?.project?.id)?.id ?? "");
  const [role, setRole] = useState<InvitedRole>(ROLES.find((r) => r.value === again?.projectRole)?.value ?? "MEMBER");
  const [sendByEmail, setSendByEmail] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<{ path: string; emailed: boolean; emailError: string | null } | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    const res = await createInvitation({ email, projectId: projectId || null, role, sendByEmail: emailIsOn && sendByEmail });
    setSaving(false);
    if (!res.success) return setError(res.error);
    setMade(res);
    onInvited();
  };

  if (made) {
    return (
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogContent
          title={made.emailed ? "Invitation sent" : "Invitation ready"}
          description={made.emailed ? `An email with this link is on its way to ${email}.` : `Send this link to ${email}.`}
          footer={<Button onClick={onClose}>Done</Button>}
        >
          <div className="space-y-4">
            {made.emailError && (
              <p role="alert" className="rounded-control bg-danger-soft px-3 py-2 text-xs text-danger">
                It couldn&rsquo;t be emailed, so pass the link on yourself. {made.emailError}
              </p>
            )}
            <CopyLink label="Invitation link" path={made.path} hint="Copy it now: it isn't shown again. Anyone who has it can create this account." />
          </div>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        title={again ? "Make a new invitation link" : "Invite someone"}
        description={again ? "The earlier link stops working." : undefined}
        footer={
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button type="submit" form="invite" variant="primary" loading={saving}>
              {emailIsOn && sendByEmail ? "Send invitation" : "Create link"}
            </Button>
          </>
        }
      >
        <form id="invite" onSubmit={submit} noValidate className="space-y-4">
          <Field label="Email" error={error} hint="They sign in with this address." required>
            <Input type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} readOnly={!!again} autoFocus={!again} />
          </Field>
          <div className="grid grid-cols-[minmax(0,1fr)_10rem] gap-3">
            <Field label="Add to a project" hint="Projects where you manage access.">
              <Select value={projectId} onChange={setProjectId} options={[{ value: "", label: "None for now" }, ...projects.map((p) => ({ value: p.id, label: p.name }))]} />
            </Field>
            <Field label="As">
              <Select value={role} onChange={(v) => setRole(v as InvitedRole)} options={ROLES} disabled={!projectId} />
            </Field>
          </div>
          {emailIsOn && <Checkbox label="Email it to them" checked={sendByEmail} onChange={(e) => setSendByEmail(e.target.checked)} />}
        </form>
      </DialogContent>
    </Dialog>
  );
}
