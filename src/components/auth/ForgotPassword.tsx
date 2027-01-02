"use client";

import React, { useState } from "react";
import { Button } from "@/components/ui/Button";
import { Field, Input } from "@/components/ui/Field";
import { requestPasswordReset } from "@/lib/actions/passwordReset";

/** In place of the sign-in form: have a reset link emailed, or, without email, who to ask for one. */
export default function ForgotPassword({ byEmail, initialEmail, onBack }: { byEmail: boolean; initialEmail: string; onBack: () => void }) {
  const [email, setEmail] = useState(initialEmail);
  const [sending, setSending] = useState(false);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    setSending(true);
    setError(null);
    const res = await requestPasswordReset(email);
    setSending(false);
    if (res.success) setSentTo(email.trim());
    else setError(res.error);
  };

  const back = <Button onClick={onBack}>Back to sign in</Button>;

  if (!byEmail || sentTo) {
    return (
      <div className="space-y-4">
        <p role="status" className="text-[13px] text-ink">
          {sentTo
            ? `If ${sentTo} has an account here, a link to choose a new password is on its way. It works for an hour; look in the spam folder if it doesn't arrive.`
            : "Ask an administrator for a reset link. They can make one in System settings, under Users."}
        </p>
        {back}
      </div>
    );
  }
  return (
    <form onSubmit={send} noValidate className="space-y-4">
      <p className="text-[13px] text-ink">We&rsquo;ll email you a link to choose a new password.</p>
      <Field label="Email" error={error}>
        <Input type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
      </Field>
      <div className="flex gap-2">
        <Button type="submit" variant="primary" loading={sending}>
          Email me a link
        </Button>
        {back}
      </div>
    </form>
  );
}
