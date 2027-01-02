"use client";

import React, { useState } from "react";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { Field, Input } from "@/components/ui/Field";
import { resetPassword } from "@/lib/actions/passwordReset";
import { MIN_PASSWORD_LENGTH } from "@/lib/auth/accountRules";
import LinkPage from "./LinkPage";

/** Choose a new password with a reset link. */
export default function ResetPasswordView({ token, email }: { token: string; email: string }) {
  const [password, setPassword] = useState("");
  const [repeated, setRepeated] = useState("");
  const [revokeTokens, setRevokeTokens] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password !== repeated) return setError("The passwords don't match.");
    setSaving(true);
    setError(null);
    const res = await resetPassword(token, password, { revokeTokens });
    if (res.success) {
      // A full navigation, so every part of the app sees the new session.
      window.location.assign("/home");
      return;
    }
    setSaving(false);
    setError(res.error);
  };

  return (
    <LinkPage title="Choose a new password">
      <p className="text-[13px] text-ink-2">This signs you out everywhere else.</p>
      <form onSubmit={submit} noValidate className="space-y-4">
        {error && (
          <p role="alert" className="rounded-control bg-danger-soft px-3 py-2 text-xs text-danger">
            {error}
          </p>
        )}
        <Field label="Account">
          <Input type="email" autoComplete="username" value={email} readOnly className="bg-surface-sunk" />
        </Field>
        <Field label="New password" hint={`At least ${MIN_PASSWORD_LENGTH} characters.`} required>
          <Input type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />
        </Field>
        <Field label="Repeat new password" required>
          <Input type="password" autoComplete="new-password" value={repeated} onChange={(e) => setRepeated(e.target.value)} />
        </Field>
        <Checkbox
          label="Also revoke my access tokens (scripts and Claude stop working until you make new ones)"
          checked={revokeTokens}
          onChange={(e) => setRevokeTokens(e.target.checked)}
        />
        <Button type="submit" variant="primary" loading={saving} className="w-full justify-center">
          Save and sign in
        </Button>
      </form>
    </LinkPage>
  );
}
