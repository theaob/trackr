"use client";

import React, { useEffect, useState } from "react";
import { canResetPasswordByEmail, createPasswordResetLink } from "@/lib/actions/passwordReset";
import CopyLink from "@/components/common/CopyLink";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { Dialog, DialogContent } from "@/components/ui/Dialog";
import type { User } from "@/types";

/** Make a link for someone who can't sign in to choose a new password. */
export default function ResetPasswordDialog({ user, onClose }: { user: User; onClose: () => void }) {
  const [emailIsOn, setEmailIsOn] = useState(false);
  const [sendByEmail, setSendByEmail] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<{ path: string; emailed: boolean; emailError: string | null } | null>(null);

  useEffect(() => {
    canResetPasswordByEmail().then(setEmailIsOn);
  }, []);

  const make = async () => {
    setSaving(true);
    setError(null);
    const res = await createPasswordResetLink(user.id, { sendByEmail: emailIsOn && sendByEmail });
    setSaving(false);
    if (res.success) setMade(res);
    else setError(res.error);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        title={`Reset ${user.name}'s password`}
        description={
          !made
            ? "This makes a link that lets them choose a new password. Until they use it, nothing changes."
            : made.emailed
              ? `An email with this link is on its way to ${user.email}.`
              : `Send this link to ${user.name}, and nobody else.`
        }
        footer={
          made ? (
            <Button onClick={onClose}>Done</Button>
          ) : (
            <>
              <Button onClick={onClose}>Cancel</Button>
              <Button variant="primary" loading={saving} onClick={make}>
                {emailIsOn && sendByEmail ? "Send link" : "Create link"}
              </Button>
            </>
          )
        }
      >
        <div className="space-y-4">
          {(error || made?.emailError) && (
            <p role="alert" className="rounded-control bg-danger-soft px-3 py-2 text-xs text-danger">
              {error ?? `It couldn't be emailed, so pass the link on yourself. ${made!.emailError}`}
            </p>
          )}
          {made ? (
            <CopyLink label="Reset link" path={made.path} hint="Copy it now: it isn't shown again. It works once, for 24 hours." />
          ) : (
            <>
              <p className="text-[13px] text-ink-2">They&rsquo;re told in their Inbox that you made one. Using it signs them out everywhere else.</p>
              {emailIsOn && <Checkbox label={`Email it to ${user.email}`} checked={sendByEmail} onChange={(e) => setSendByEmail(e.target.checked)} />}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
