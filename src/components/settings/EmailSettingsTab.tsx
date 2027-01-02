"use client";

import React, { useCallback, useEffect, useState } from "react";
import { AlertCircle, Loader2, Send } from "lucide-react";
import { getEmailSettings, saveEmailSettings, sendTestEmail, type EmailSettingsForm } from "@/lib/actions/email";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { Field, Input } from "@/components/ui/Field";
import { Select } from "@/components/ui/Select";
import { useToast } from "@/components/ui/Toast";
import SaveBar from "./SaveBar";

const SECURITY = [
  { value: "STARTTLS", label: "STARTTLS (usually port 587)", port: 587 },
  { value: "TLS", label: "TLS (usually port 465)", port: 465 },
  { value: "NONE", label: "Not encrypted (usually port 25)", port: 25 },
] as const;

export default function EmailSettingsTab() {
  const { toast } = useToast();
  const [saved, setSaved] = useState<EmailSettingsForm | null>(null);
  const [form, setForm] = useState<EmailSettingsForm | null>(null);
  const [hasPassword, setHasPassword] = useState(false);
  // Undefined while the stored password is left as it is.
  const [password, setPassword] = useState<string | undefined>(undefined);
  const [lastError, setLastError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  const load = useCallback(async () => {
    const res = await getEmailSettings();
    if (!res.success) return setError(res.error);
    setSaved(res.settings);
    // Most likely the address it's open at right now.
    setForm({ ...res.settings, appUrl: res.settings.appUrl || window.location.origin });
    setHasPassword(res.hasPassword);
    setPassword(undefined);
    setLastError(res.lastError);
    setError(null);
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  if (!form || !saved) {
    return error ? (
      <p role="alert" className="text-xs text-danger">
        {error}
      </p>
    ) : (
      <p role="status" className="flex items-center gap-2 text-xs text-muted">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        Loading…
      </p>
    );
  }

  const set = <K extends keyof EmailSettingsForm>(key: K, value: EmailSettingsForm[K]) => setForm({ ...form, [key]: value });
  const setUp = !!saved.host;
  const dirty =
    password !== undefined ||
    (Object.keys(form) as (keyof EmailSettingsForm)[]).some((key) => form[key] !== saved[key] && !(key === "appUrl" && !setUp && form.appUrl === window.location.origin));

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    const res = await saveEmailSettings(form, password);
    setSaving(false);
    if (!res.success) return setError(res.error);
    toast({ title: "Email settings saved", tone: "success" });
    await load();
  };

  const test = async () => {
    setTesting(true);
    const res = await sendTestEmail();
    setTesting(false);
    setLastError(res.success ? null : res.error);
    if (res.success) toast({ title: "Test email sent", description: `To ${res.to}. Look in the spam folder if it doesn't arrive.`, tone: "success" });
  };

  return (
    <div className="space-y-5">
      <p className="text-[13px] text-ink-2">
        Without a mail server everything still works: notifications stay in the Inbox, and you copy invitation and password reset links yourself.
      </p>
      {lastError && (
        <p role="alert" className="flex items-start gap-2 rounded-card bg-danger-soft px-3 py-2 text-xs text-danger">
          <AlertCircle className="mt-px h-4 w-4 shrink-0" aria-hidden="true" />
          <span>The last email couldn&rsquo;t be sent. {lastError}</span>
        </p>
      )}
      <form id="email-settings" onSubmit={save} noValidate className="space-y-4 rounded-card border border-subtle bg-surface p-4">
        {error && (
          <p role="alert" className="rounded-control bg-danger-soft px-3 py-2 text-xs text-danger">
            {error}
          </p>
        )}
        <div className="grid grid-cols-[minmax(0,1fr)_16rem_6rem] gap-3">
          <Field label="Mail server" required>
            <Input placeholder="smtp.example.com" value={form.host} onChange={(e) => set("host", e.target.value)} autoComplete="off" />
          </Field>
          <Field label="Encryption">
            <Select
              value={form.security}
              onChange={(value) => {
                const next = SECURITY.find((s) => s.value === value)!;
                // Follow with the port, unless it was changed to one of its own.
                const usual = SECURITY.some((s) => s.port === form.port);
                setForm({ ...form, security: next.value, port: usual ? next.port : form.port });
              }}
              options={SECURITY.map(({ value, label }) => ({ value, label }))}
            />
          </Field>
          <Field label="Port" required>
            <Input type="number" min={1} max={65535} value={form.port || ""} onChange={(e) => set("port", Number(e.target.value))} />
          </Field>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Username" hint="Leave empty if the server doesn't ask for one.">
            <Input value={form.user} onChange={(e) => set("user", e.target.value)} autoComplete="off" />
          </Field>
          <Field label="Password" hint={hasPassword ? "One is saved. Type to replace it." : undefined}>
            <Input
              type="password"
              value={password ?? ""}
              placeholder={hasPassword ? "••••••••" : undefined}
              onChange={(e) => setPassword(e.target.value || undefined)}
              autoComplete="new-password"
            />
          </Field>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Send from" hint="An address this server may send as." required>
            <Input type="email" placeholder="tamam@example.com" value={form.from} onChange={(e) => set("from", e.target.value)} autoComplete="off" />
          </Field>
          <Field label="Tamam's address" hint="Where people open Tamam. Links in emails start with it." required>
            <Input type="url" value={form.appUrl} onChange={(e) => set("appUrl", e.target.value)} />
          </Field>
        </div>
        <div className="border-t border-subtle pt-4">
          <Checkbox label="Send email" checked={form.enabled} onChange={(e) => set("enabled", e.target.checked)} />
          <p className="mt-1 pl-6 text-xs text-ink-2">
            People then get emails about assignments, mentions and due dates. Each person can change that in their account menu.
          </p>
        </div>
      </form>
      <div className="flex items-center gap-3">
        <Button onClick={test} loading={testing} disabled={!setUp || dirty}>
          {!testing && <Send className="h-3.5 w-3.5" aria-hidden="true" />}
          Send a test email
        </Button>
        <p className="text-xs text-ink-2">{!setUp || dirty ? "Save first, then send yourself a test." : "It goes to your own address."}</p>
      </div>
      <SaveBar
        dirty={dirty}
        saving={saving}
        form="email-settings"
        onDiscard={() => {
          setForm({ ...saved, appUrl: saved.appUrl || window.location.origin });
          setPassword(undefined);
          setError(null);
        }}
      />
    </div>
  );
}
