"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { Archive } from "lucide-react";
import type { Project } from "@/types";
import { deleteProject, setProjectArchived } from "@/lib/actions/projects";
import { Button } from "@/components/ui/Button";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { Dialog, DialogContent } from "@/components/ui/Dialog";
import { Field, Input } from "@/components/ui/Field";
import { useToast } from "@/components/ui/Toast";

function useSetArchived(project: Pick<Project, "id" | "name">) {
  const router = useRouter();
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const setArchived = async (archived: boolean) => {
    setBusy(true);
    const res = await setProjectArchived(project.id, archived);
    setBusy(false);
    if (!res.success) {
      toast({ title: res.error || "That didn't work.", tone: "danger" });
      return;
    }
    toast({ title: `${project.name} ${archived ? "archived" : "restored"}`, tone: "success" });
    router.refresh();
  };
  return { busy, setArchived };
}

/** Across the top of every page of an archived project. */
export function ArchivedBanner({ project, canRestore }: { project: Project; canRestore: boolean }) {
  const { busy, setArchived } = useSetArchived(project);
  return (
    <div role="status" className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-subtle bg-warning-soft px-4 py-2 text-[13px] text-ink">
      <Archive className="h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        This project is archived. You can read everything in it, but not change it.
        {!canRestore && " A project administrator can restore it."}
      </span>
      {canRestore && (
        <Button size="sm" loading={busy} onClick={() => setArchived(false)}>
          Restore project
        </Button>
      )}
    </div>
  );
}

/** The end of Project settings, Details. */
export function ArchiveProject({ project }: { project: Project }) {
  const { busy, setArchived } = useSetArchived(project);
  const [confirm, dialog] = useConfirm();
  return (
    <section aria-labelledby="archive-project" className="mt-8 flex max-w-xl items-start justify-between gap-4 border-t border-subtle pt-5">
      {dialog}
      <div>
        <h3 id="archive-project" className="text-[13px] font-medium text-ink">
          Archive project
        </h3>
        <p className="mt-0.5 text-xs text-ink-2">
          For a project that&rsquo;s finished. It becomes read-only and leaves the sidebar, Home and search. Nothing is deleted, and you can restore it any time.
        </p>
      </div>
      <Button
        loading={busy}
        onClick={async () => {
          const ok = await confirm({
            title: `Archive ${project.name}?`,
            description: "Nobody can change anything in it until it's restored. Its webhooks go quiet too.",
            confirmLabel: "Archive project",
            danger: false,
          });
          if (ok) await setArchived(true);
        }}
      >
        Archive
      </Button>
    </section>
  );
}

/** Deletes a project with everything in it, once its key is typed. */
export function DeleteProject({ project }: { project: Pick<Project, "id" | "key" | "name" | "archivedAt"> }) {
  const router = useRouter();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const matches = typed.trim().toUpperCase() === project.key;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!matches || busy) return;
    setBusy(true);
    const res = await deleteProject(project.id, typed);
    setBusy(false);
    if (!res.success) {
      setError(res.error);
      return;
    }
    toast({ title: `${res.name} deleted`, tone: "success" });
    router.push("/");
    router.refresh();
  };

  return (
    <section aria-labelledby="delete-project" className="mt-5 flex max-w-xl items-start justify-between gap-4 border-t border-subtle pt-5">
      <div>
        <h3 id="delete-project" className="text-[13px] font-medium text-ink">
          Delete project
        </h3>
        <p className="mt-0.5 text-xs text-ink-2">
          Deletes its issues, comments, attachments, sprints and releases for everyone. This can&rsquo;t be undone.
          {!project.archivedAt && " To keep them but get the project out of the way, archive it instead."}
        </p>
      </div>
      <Button
        variant="danger"
        onClick={() => {
          setTyped("");
          setError(null);
          setOpen(true);
        }}
      >
        Delete…
      </Button>
      <Dialog open={open} onOpenChange={(next) => !busy && setOpen(next)}>
        <DialogContent
          size="sm"
          title={`Delete ${project.name}?`}
          description="Everything in it is deleted for everyone, and can't be restored except from a backup."
          footer={
            <>
              <Button onClick={() => setOpen(false)} disabled={busy}>
                Cancel
              </Button>
              <Button type="submit" form="delete-project-form" variant="danger" loading={busy} disabled={!matches}>
                Delete project
              </Button>
            </>
          }
        >
          <form id="delete-project-form" onSubmit={submit} className="pb-2">
            <Field label={`Type ${project.key} to confirm`} error={error}>
              <Input autoFocus autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} />
            </Field>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}
