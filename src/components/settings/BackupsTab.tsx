"use client";

import React, { useCallback, useEffect, useState } from "react";
import { AlertCircle, Download, Loader2, ShieldAlert, Trash2 } from "lucide-react";
import { createBackupNow, deleteBackup, getBackups, saveBackupSettings } from "@/lib/actions/backups";
import type { BackupFile, BackupSettings } from "@/lib/backup";
import { formatFileSize } from "@/lib/attachments";
import { Button, IconButton } from "@/components/ui/Button";
import { Switch } from "@/components/ui/Checkbox";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { Select } from "@/components/ui/Select";
import { useToast } from "@/components/ui/Toast";
import { Tooltip } from "@/components/ui/Popover";

const KEEP_OPTIONS = [7, 14, 30].map((n) => ({ value: String(n), label: `${n} days` }));

/** While a backup is being made elsewhere (the daily one, or another tab), look again this often. */
const POLL_MS = 3000;

export default function BackupsTab() {
  const { toast } = useToast();
  const [confirm, confirmDialog] = useConfirm();
  const [backups, setBackups] = useState<BackupFile[] | null>(null);
  const [settings, setSettings] = useState<BackupSettings | null>(null);
  const [running, setRunning] = useState(false);
  const [making, setMaking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await getBackups();
    if (!res.success) {
      setError(res.error || "Couldn't load the backups.");
      return;
    }
    setError(null);
    setBackups(res.backups);
    setSettings(res.settings);
    setRunning(res.running);
  }, []);

  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    if (!running || making) return;
    const timer = setInterval(load, POLL_MS);
    return () => clearInterval(timer);
  }, [running, making, load]);

  const save = async (next: BackupSettings) => {
    const previous = settings;
    setSettings(next);
    const res = await saveBackupSettings({ automatic: next.automatic, keep: next.keep });
    if (!res.success) {
      setSettings(previous);
      toast({ title: res.error || "Couldn't save the setting.", tone: "danger" });
      return;
    }
    await load();
  };

  const make = async () => {
    setMaking(true);
    const res = await createBackupNow();
    setMaking(false);
    if (res.success) toast({ title: "Backup made", description: "Download it to keep a copy somewhere else.", tone: "success" });
    else toast({ title: "The backup wasn't made", description: res.error, tone: "danger" });
    await load();
  };

  const remove = async (backup: BackupFile) => {
    const ok = await confirm({
      title: "Delete this backup?",
      description: `The backup from ${new Date(backup.createdAt).toLocaleString()} is deleted for good.`,
      confirmLabel: "Delete backup",
    });
    if (!ok) return;
    const res = await deleteBackup(backup.name);
    if (!res.success) toast({ title: res.error || "Couldn't delete the backup.", tone: "danger" });
    await load();
  };

  const th = "h-9 border-b border-subtle px-3 text-left text-xs font-medium text-ink-2";
  const td = "border-b border-subtle px-3 py-2 text-[13px] text-ink";
  const busy = making || running;

  return (
    <div className="space-y-6">
      {confirmDialog}
      <p className="flex items-start gap-2 rounded-card border border-subtle bg-warning-soft px-3 py-2.5 text-xs text-ink">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
        <span>
          Backups are saved next to Tamam&rsquo;s own data, so a broken disk takes both: download one regularly and keep it somewhere else. A backup holds
          everything, including password hashes, webhook secrets and the mail server&rsquo;s password, so keep it private.
        </span>
      </p>

      {error && (
        <p role="alert" className="flex items-center gap-2 rounded-card bg-danger-soft px-3 py-2 text-xs text-danger">
          <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
          {error}
        </p>
      )}

      {settings && (
        <section aria-labelledby="daily-backups" className="rounded-card border border-subtle bg-surface p-4">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h3 id="daily-backups" className="text-[13px] font-medium text-ink">
                Back up every day
              </h3>
              <p className="mt-0.5 text-xs text-ink-2">The oldest automatic backup is deleted when a new one is made. Backups you make yourself are kept until you delete them.</p>
            </div>
            <Switch aria-labelledby="daily-backups" checked={settings.automatic} onCheckedChange={(automatic) => save({ ...settings, automatic })} />
          </div>
          {settings.automatic && (
            <div className="mt-3 flex items-center gap-2 border-t border-subtle pt-3">
              <span className="text-xs text-ink-2">Keep the last</span>
              <Select
                aria-label="Keep the last"
                className="w-28"
                value={String(settings.keep)}
                onChange={(v) => save({ ...settings, keep: Number(v) })}
                options={KEEP_OPTIONS}
              />
            </div>
          )}
          {settings.lastError && (
            <p role="alert" className="mt-3 flex items-start gap-2 rounded-card bg-danger-soft px-3 py-2 text-xs text-danger">
              <AlertCircle className="mt-px h-4 w-4 shrink-0" aria-hidden="true" />
              <span>The last automatic backup failed. {settings.lastError} It&rsquo;s tried again every hour.</span>
            </p>
          )}
        </section>
      )}

      <section aria-labelledby="backup-list" className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h3 id="backup-list" className="text-[13px] font-medium text-ink">
            Backups
          </h3>
          <Button variant="primary" loading={busy} onClick={make}>
            {busy ? "Backing up…" : "Back up now"}
          </Button>
        </div>
        <div className="overflow-x-auto rounded-card border border-subtle bg-surface">
          {backups === null ? (
            !error && (
              <p className="flex items-center justify-center gap-2 p-8 text-xs text-muted">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                Loading backups…
              </p>
            )
          ) : backups.length === 0 ? (
            <p className="p-8 text-center text-xs text-muted">No backups yet.</p>
          ) : (
            <table className="w-full border-separate border-spacing-0">
              <caption className="sr-only">Backups</caption>
              <thead>
                <tr>
                  <th scope="col" className={th}>
                    Made
                  </th>
                  <th scope="col" className={th}>
                    Kind
                  </th>
                  <th scope="col" className={`${th} text-right`}>
                    Size
                  </th>
                  <th scope="col" className={`${th} w-24`}>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {backups.map((backup) => {
                  const when = new Date(backup.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
                  return (
                    <tr key={backup.name} className="hover:bg-surface-sunk/60">
                      <td className={td}>
                        {when}
                        <span className="block font-mono text-[11px] text-muted">{backup.name}</span>
                      </td>
                      <td className={`${td} text-ink-2`}>{backup.kind === "auto" ? "Automatic" : "Made by hand"}</td>
                      <td className={`${td} text-right tabular-nums text-ink-2`}>{formatFileSize(backup.size)}</td>
                      <td className={`${td} text-right`}>
                        <span className="inline-flex items-center gap-0.5">
                          <Tooltip content="Download">
                            <a
                              href={`/api/backups/${backup.name}`}
                              download
                              aria-label={`Download the backup from ${when}`}
                              className="inline-flex h-7 w-7 items-center justify-center rounded-control text-ink-2 hover:bg-surface-sunk hover:text-ink"
                            >
                              <Download className="h-4 w-4" aria-hidden="true" />
                            </a>
                          </Tooltip>
                          <IconButton size="sm" label={`Delete the backup from ${when}`} icon={<Trash2 aria-hidden="true" />} onClick={() => remove(backup)} />
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
        <p className="text-xs text-ink-2">
          To put one back, stop Tamam and run <code className="font-mono text-[11px]">scripts/restore-backup.cjs</code> with the backup&rsquo;s name. The README has the
          commands.
        </p>
      </section>
    </div>
  );
}
