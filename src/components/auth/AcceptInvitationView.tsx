"use client";

import React, { useState } from "react";
import { Button } from "@/components/ui/Button";
import { Field, Input } from "@/components/ui/Field";
import { Select } from "@/components/ui/Select";
import { acceptInvitation } from "@/lib/actions/invitations";
import { JOB_TITLES, MIN_PASSWORD_LENGTH } from "@/lib/auth/accountRules";
import LinkPage from "./LinkPage";

interface AcceptInvitationViewProps {
  token: string;
  email: string;
  invitedBy: string | null;
  project: string | null;
}

/** Create the account an invitation is for. */
export default function AcceptInvitationView({ token, email, invitedBy, project }: AcceptInvitationViewProps) {
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState(JOB_TITLES[0]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    const res = await acceptInvitation(token, { name, password, role });
    if (res.success) {
      // A full navigation, so every part of the app sees the new session.
      window.location.assign(res.path);
      return;
    }
    setSaving(false);
    setError(res.error);
  };

  return (
    <LinkPage title="Create your account">
      <p className="text-[13px] text-ink-2">
        {invitedBy ?? "An administrator"} invited you to {project ? <strong className="font-semibold text-ink">{project}</strong> : "Tamam"}.
      </p>
      <form onSubmit={submit} noValidate className="space-y-4">
        {error && (
          <p role="alert" className="rounded-control bg-danger-soft px-3 py-2 text-xs text-danger">
            {error}
          </p>
        )}
        <Field label="Email" hint="You sign in with this address.">
          <Input type="email" autoComplete="username" value={email} readOnly className="bg-surface-sunk" />
        </Field>
        <Field label="Full name" required>
          <Input autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} autoFocus />
        </Field>
        <Field label="Password" hint={`At least ${MIN_PASSWORD_LENGTH} characters.`} required>
          <Input type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
        <Field label="Role">
          <Select value={role} onChange={setRole} options={JOB_TITLES.map((r) => ({ value: r, label: r }))} />
        </Field>
        <Button type="submit" variant="primary" loading={saving} className="w-full justify-center">
          Create account
        </Button>
      </form>
    </LinkPage>
  );
}
