"use client";

import React, { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { getEmailPreferences, saveEmailPreferences, type EmailPreferences } from "@/lib/actions/email";
import { Button } from "@/components/ui/Button";
import { Switch } from "@/components/ui/Checkbox";
import { Dialog, DialogContent } from "@/components/ui/Dialog";
import { useToast } from "@/components/ui/Toast";

const CHOICES: { name: keyof EmailPreferences; label: string; hint: string; adminOnly?: boolean }[] = [
  { name: "emailAssigned", label: "Assigned to you", hint: "Someone gives you an issue." },
  { name: "emailMentions", label: "Mentions", hint: "Someone mentions you in a comment or description." },
  { name: "emailDueDates", label: "Due dates", hint: "An issue of yours is due tomorrow, or is overdue." },
  { name: "emailComments", label: "Comments", hint: "On issues you reported, watch or are assigned to." },
  { name: "emailStatusChanges", label: "Status changes", hint: "Of issues you watch or are assigned to." },
  { name: "emailSystem", label: "Problems with Tamam", hint: "Such as a backup that failed. Only for administrators.", adminOnly: true },
];

/** Which Inbox notifications also arrive by email. Each switch saves by itself. */
export default function EmailPreferencesDialog({ onClose }: { onClose: () => void }) {
  const { toast } = useToast();
  const [loaded, setLoaded] = useState<{ email: string; emailIsOn: boolean; isAdmin: boolean } | null>(null);
  const [preferences, setPreferences] = useState<EmailPreferences | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getEmailPreferences().then((res) => {
      if (!res.success) return setError(res.error);
      setLoaded(res);
      setPreferences(res.preferences);
    });
  }, []);

  const change = async (name: keyof EmailPreferences, on: boolean) => {
    setPreferences((prev) => prev && { ...prev, [name]: on });
    const res = await saveEmailPreferences({ [name]: on });
    if (res.success) return;
    setPreferences((prev) => prev && { ...prev, [name]: !on });
    toast({ title: res.error, tone: "danger" });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        title="Email notifications"
        description={
          !loaded
            ? "Everything here also arrives in your Inbox."
            : loaded.emailIsOn
              ? `Sent to ${loaded.email}. Everything also arrives in your Inbox, and what you read there first isn't emailed.`
              : "This install doesn't send email yet, so these only arrive in your Inbox. Your choices are kept for when an administrator sets it up."
        }
        footer={<Button onClick={onClose}>Done</Button>}
      >
        {error ? (
          <p role="alert" className="text-xs text-danger">
            {error}
          </p>
        ) : !preferences || !loaded ? (
          <p role="status" className="flex items-center gap-2 py-6 text-xs text-muted">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            Loading…
          </p>
        ) : (
          <ul className="divide-y divide-subtle">
            {CHOICES.filter((c) => !c.adminOnly || loaded.isAdmin).map(({ name, label, hint }) => (
              <li key={name} className="flex items-center justify-between gap-4 py-2.5 first:pt-0 last:pb-0">
                <div>
                  <p id={`${name}-label`} className="text-[13px] font-medium text-ink">
                    {label}
                  </p>
                  <p id={`${name}-hint`} className="text-xs text-ink-2">
                    {hint}
                  </p>
                </div>
                <Switch aria-labelledby={`${name}-label`} aria-describedby={`${name}-hint`} checked={preferences[name]} onCheckedChange={(on) => change(name, on)} />
              </li>
            ))}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  );
}
