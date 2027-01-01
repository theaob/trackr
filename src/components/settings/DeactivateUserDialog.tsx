"use client";

import React, { useEffect, useState } from "react";
import type { User } from "@/types";
import { deactivateUser, getDeactivationImpact } from "@/lib/actions/instanceAdmins";
import { useCurrentUser } from "@/context/UserContext";
import UserAvatar from "@/components/common/UserAvatar";
import { Button } from "@/components/ui/Button";
import { Dialog, DialogContent } from "@/components/ui/Dialog";
import { Field } from "@/components/ui/Field";
import { Combobox } from "@/components/ui/Select";

interface DeactivateUserDialogProps {
  user: User;
  /** Who can take over their projects. */
  successors: User[];
  onClose: () => void;
  onDeactivated: (deactivatedAt: string | Date | null, openIssues: number) => void;
}

/** Says what deactivating someone does and, when they run projects, asks who takes those over. */
export default function DeactivateUserDialog({ user, successors, onClose, onDeactivated }: DeactivateUserDialogProps) {
  const { currentUser } = useCurrentUser();
  const [impact, setImpact] = useState<{ projects: { key: string; name: string }[]; openIssues: number } | null>(null);
  const [successorId, setSuccessorId] = useState<string>(currentUser?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    getDeactivationImpact(user.id).then((res) => {
      if (!live) return;
      if (res.success) setImpact(res);
      else setError(res.error || "Couldn't check what this account is used for.");
    });
    return () => {
      live = false;
    };
  }, [user.id]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    const res = await deactivateUser(user.id, impact?.projects.length ? successorId : null);
    setBusy(false);
    if (res.success) onDeactivated(res.deactivatedAt, res.openIssues);
    else setError(res.error || "Couldn't deactivate the account.");
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent
        size="sm"
        title={`Deactivate ${user.name}?`}
        description="They're signed out everywhere, their access tokens stop working for good, and they can't be given new work. Everything they did stays, and you can reactivate them later."
        footer={
          <>
            <Button onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button variant="danger" loading={busy} disabled={!impact} onClick={submit}>
              Deactivate
            </Button>
          </>
        }
      >
        <div className="space-y-4 text-[13px] text-ink">
          {impact && impact.openIssues > 0 && (
            <p>
              {impact.openIssues} open {impact.openIssues === 1 ? "issue stays" : "issues stay"} assigned to them until someone reassigns {impact.openIssues === 1 ? "it" : "them"}.
            </p>
          )}
          {impact && impact.projects.length > 0 && (
            <Field
              label={`Who takes over ${impact.projects.map((p) => p.name).join(", ")}?`}
              hint="They become an administrator there, and the lead where this person was."
            >
              <Combobox
                value={successorId}
                onChange={setSuccessorId}
                searchPlaceholder="Find a person…"
                options={successors.map((u) => ({
                  value: u.id,
                  label: u.id === currentUser?.id ? `${u.name} (you)` : u.name,
                  keywords: u.email,
                  icon: <UserAvatar user={u} size="xs" />,
                }))}
              />
            </Field>
          )}
          {error && (
            <p role="alert" className="rounded-card bg-danger-soft px-3 py-2 text-xs text-danger">
              {error}
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
