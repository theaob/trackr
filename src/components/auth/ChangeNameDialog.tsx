"use client";

import React, { useState } from "react";
import { useCurrentUser } from "@/context/UserContext";
import { changeOwnName } from "@/lib/actions/auth";
import { Button } from "@/components/ui/Button";
import { Dialog, DialogContent } from "@/components/ui/Dialog";
import { Field, Input } from "@/components/ui/Field";
import { useToast } from "@/components/ui/Toast";

export default function ChangeNameDialog({ onClose }: { onClose: () => void }) {
  const { currentUser, users, setCurrentUser, setUsers } = useCurrentUser();
  const { toast } = useToast();
  const [name, setName] = useState(currentUser?.name ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    const res = await changeOwnName(name);
    setSaving(false);
    if (!res.success) return setError(res.error);
    if (currentUser) {
      setCurrentUser({ ...currentUser, name: res.name });
      setUsers(users.map((u) => (u.id === currentUser.id ? { ...u, name: res.name } : u)));
    }
    toast({ title: "Name changed", tone: "success" });
    onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        size="sm"
        title="Change your name"
        footer={
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button type="submit" form="change-name" variant="primary" loading={saving}>
              Save
            </Button>
          </>
        }
      >
        <form id="change-name" onSubmit={save} noValidate>
          <Field label="Name" error={error} hint="Everyone sees this, on old issues and comments too. Mentions use it from now on." required>
            <Input value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" maxLength={100} autoFocus />
          </Field>
        </form>
      </DialogContent>
    </Dialog>
  );
}
