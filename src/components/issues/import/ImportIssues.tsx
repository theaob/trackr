"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { FileUp, Loader2 } from "lucide-react";
import type { CustomField, Project } from "@/types";
import CustomFieldRenderer from "@/components/common/CustomFieldRenderer";
import { IssueTypeIcon } from "@/components/common/IssueIcons";
import { Button } from "@/components/ui/Button";
import { Field, Input } from "@/components/ui/Field";
import { Select } from "@/components/ui/Select";
import { useProjectPermissions } from "@/hooks/useProjectPermissions";
import { findProjectIssueKeys, importIssues } from "@/lib/actions/issueImport";
import { MAX_BULK_BATCH } from "@/lib/bulkIssues";
import {
  IMPORT_FIELDS,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_ROWS,
  guessDayOrder,
  guessMapping,
  parseCsv,
  planImport,
  type CsvFile,
  type DayOrder,
  type ImportContext,
} from "@/lib/issueImport";
import { isValidLabelName } from "@/lib/labels";
import { prettifyStatusName } from "@/lib/workflowDisplay";

const PREVIEWED = 20;
const LISTED = 50;
const SKIP = "";
const count = (n: number, what = "issue") => `${n.toLocaleString()} ${what}${n === 1 ? "" : "s"}`;
const lineList = (lines: number[]) => `${lines.length === 1 ? "line" : "lines"} ${lines.slice(0, 5).join(", ")}${lines.length > 5 ? ` and ${lines.length - 5} more` : ""}`;

/** Spreadsheets on Windows still save CSV in the system's own encoding rather than UTF-8. */
async function readText(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const utf16 = (bytes[0] === 0xff && bytes[1] === 0xfe && "utf-16le") || (bytes[0] === 0xfe && bytes[1] === 0xff && "utf-16be");
  if (utf16) return new TextDecoder(utf16).decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/** Issues from a CSV file: choose it, say what its columns are, look at what it makes, then create them. */
export default function ImportIssues({ project, context }: { project: Project; context: ImportContext }) {
  const permissions = useProjectPermissions(project);
  const issuesHref = `/projects/${project.key}/issues`;
  const fileInput = useRef<HTMLInputElement>(null);
  const [fileName, setFileName] = useState("");
  const [file, setFile] = useState<CsvFile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mapping, setMapping] = useState<(string | null)[]>([]);
  const [dayOrder, setDayOrder] = useState<DayOrder | null>(null);
  const [defaults, setDefaults] = useState<Record<string, string>>({});
  const [label, setLabel] = useState("");
  const [knownKeys, setKnownKeys] = useState<Set<string>>(new Set());
  const [progress, setProgress] = useState<number | null>(null);
  const [result, setResult] = useState<{ created: number; label: string; failed: { line: number; error: string }[] } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  const choose = async (chosen: File | undefined) => {
    if (!chosen) return;
    setError(null);
    setFile(null);
    if (chosen.size > MAX_IMPORT_BYTES) return setError("That file is over 10 MB.");
    const parsed = parseCsv(await readText(chosen));
    if (!parsed.rows.length) return setError("There are no rows in that file. Its first line should name the columns.");
    if (parsed.rows.length > MAX_IMPORT_ROWS) {
      return setError(`That file has ${parsed.rows.length.toLocaleString()} rows, and at most ${MAX_IMPORT_ROWS.toLocaleString()} can be imported at a time. Split it into smaller files.`);
    }
    setFileName(chosen.name);
    setMapping(guessMapping(parsed.headers, context.customFields));
    setDayOrder(null);
    setDefaults({});
    setFile(parsed);
  };

  // Whether the keys in a parent column are issues of this project.
  const parentColumn = mapping.indexOf("parent");
  useEffect(() => {
    if (!file || parentColumn < 0) return;
    let current = true;
    const keys = [...new Set(file.rows.map((r) => r.cells[parentColumn]).filter(Boolean))];
    if (keys.length) findProjectIssueKeys(project.id, keys).then((found) => current && setKnownKeys(new Set(found)));
    return () => {
      current = false;
    };
  }, [file, parentColumn, project.id]);

  const dates = useMemo(() => {
    if (!file) return null;
    const dateFields = new Set(["start", "due", ...context.customFields.filter((f) => f.type === "DATE").map((f) => `cf:${f.id}`)]);
    return guessDayOrder(mapping.flatMap((m, i) => (m && dateFields.has(m) ? file.rows.map((r) => r.cells[i]) : [])));
  }, [file, mapping, context.customFields]);

  const plan = useMemo(
    () => (file ? planImport(file, mapping, context, { dayOrder: dayOrder ?? dates?.order, defaults, knownKeys }) : null),
    [file, mapping, context, dayOrder, dates, defaults, knownKeys]
  );
  const required = context.customFields.filter((f) => {
    if (!file || !f.required) return false;
    const at = mapping.indexOf(`cf:${f.id}`);
    return at < 0 || file.rows.some((r) => !r.cells[at]);
  });
  const hasTitle = mapping.includes("title");
  const labelError = label.trim() && !isValidLabelName(label.trim()) ? "Labels can't contain spaces." : undefined;

  const run = async () => {
    if (!plan || progress !== null) return;
    setProgress(0);
    const parents: Record<number, string> = {};
    const failed: { line: number; error: string }[] = [];
    let created = 0;
    for (let i = 0; i < plan.items.length; i += MAX_BULK_BATCH) {
      const batch = plan.items.slice(i, i + MAX_BULK_BATCH);
      const needed = Object.fromEntries(batch.flatMap((b) => (b.parentLine !== undefined && parents[b.parentLine] ? [[b.parentLine, parents[b.parentLine]]] : [])));
      const res = await importIssues(project.id, batch, { parents: needed, label: label.trim() || undefined }).catch(() => ({
        success: false as const,
        error: "The server couldn't be reached, so this one may or may not be there.",
      }));
      if (res.success) {
        created += res.created.length;
        failed.push(...res.failed);
        for (const c of res.created) parents[c.line] = c.id;
      } else failed.push(...batch.map((b) => ({ line: b.line, error: res.error })));
      setProgress(Math.min(plan.items.length, i + batch.length));
    }
    setProgress(null);
    setResult({ created, label: label.trim(), failed: failed.sort((a, b) => a.line - b.line) });
    setTimeout(() => heading.current?.focus(), 0);
  };

  const fieldOptions = [
    { value: SKIP, label: "Don't import" },
    ...IMPORT_FIELDS.filter((f) => f.id !== "sprint" || !context.isKanban).map((f) => ({ value: f.id as string, label: f.label as string })),
    ...context.customFields.map((f) => ({ value: `cf:${f.id}`, label: f.name })),
  ];

  const page = (children: React.ReactNode) => (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex max-w-4xl flex-col gap-6 px-4 py-6 sm:px-6">
        <div>
          <Link href={issuesHref} className="text-xs text-ink-2 hover:text-ink hover:underline">
            {project.name} issues
          </Link>
          <h1 ref={heading} tabIndex={-1} className="mt-1 text-xl font-semibold text-ink focus:outline-none">
            {result ? `Imported ${count(result.created)}` : "Import issues"}
          </h1>
        </div>
        {children}
      </div>
    </div>
  );

  if (!permissions.canCreateIssue) return page(<p className="text-[13px] text-ink-2">You can&rsquo;t create issues in this project.</p>);

  if (result) {
    const list = result.label ? `${issuesHref}?tql=${encodeURIComponent(`project = ${project.key} AND labels = "${result.label}"`)}` : issuesHref;
    return page(
      <>
        {result.failed.length > 0 && (
          <Notes title={`${count(result.failed.length, "row")} couldn't be imported`}>
            {result.failed.map((f) => (
              <li key={f.line}>
                Line {f.line}: {f.error}
              </li>
            ))}
          </Notes>
        )}
        <div className="flex gap-2">
          <Link href={list} className="inline-flex h-8 items-center rounded-control bg-accent px-3 text-[13px] font-medium text-accent-fg hover:bg-accent-hover">
            {result.label ? "See the imported issues" : "Go to issues"}
          </Link>
          <Button
            onClick={() => {
              setResult(null);
              setFile(null);
            }}
          >
            Import another file
          </Button>
        </div>
      </>
    );
  }

  return page(
    <>
      <section aria-label="File" className="flex flex-col gap-2">
        <p className="max-w-2xl text-[13px] text-ink-2">
          From a CSV file, as most spreadsheets and trackers can save. Its first line names the columns. You see what it makes before anything is created.
        </p>
        <div className="flex items-center gap-3">
          <input
            ref={fileInput}
            type="file"
            accept=".csv,.tsv,.txt,text/csv"
            aria-label="CSV file"
            className="sr-only"
            tabIndex={-1}
            onChange={(e) => {
              choose(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
          <Button key={file ? "another" : "first"} variant={file ? "secondary" : "primary"} disabled={progress !== null} onClick={() => fileInput.current?.click()}>
            <FileUp className="h-4 w-4" aria-hidden="true" />
            {file ? "Choose another file…" : "Choose a file…"}
          </Button>
          {file && (
            <span className="min-w-0 truncate text-[13px] text-ink">
              {fileName}, {count(file.rows.length, "row")}
            </span>
          )}
        </div>
        {error && (
          <p role="alert" className="text-xs text-danger">
            {error}
          </p>
        )}
      </section>

      {file && plan && (
        <>
          <section aria-labelledby="import-columns" className="flex flex-col gap-2">
            <h2 id="import-columns" className="text-sm font-semibold text-ink">
              Columns
            </h2>
            <ul className="divide-y divide-subtle rounded-card border border-subtle bg-surface">
              {file.headers.map((header, i) => (
                <li key={i} className="grid items-center gap-x-4 gap-y-1 px-3 py-2 sm:grid-cols-[1fr_14rem]">
                  <div className="min-w-0">
                    <p className="truncate text-[13px] font-medium text-ink">{header}</p>
                    <p className="truncate text-xs text-ink-2">{file.rows.find((r) => r.cells[i])?.cells[i] ?? "Empty"}</p>
                  </div>
                  <Select
                    aria-label={`What “${header}” holds`}
                    value={mapping[i] ?? SKIP}
                    // A field comes from one column, so the one that had it before lets go.
                    onChange={(v) => setMapping((prev) => prev.map((m, at) => (at === i ? v || null : m === v ? null : m)))}
                    options={fieldOptions}
                    searchable
                  />
                </li>
              ))}
            </ul>
          </section>

          {hasTitle && (
            <section aria-label="Options" className="grid gap-4 sm:grid-cols-2">
              {dates && !dates.certain && (
                <Field label="Dates like 3/4/2026 mean">
                  <Select
                    value={dayOrder ?? dates.order}
                    onChange={(v) => setDayOrder(v as DayOrder)}
                    options={[
                      { value: "dmy", label: "3 April (day first)" },
                      { value: "mdy", label: "March 4 (month first)" },
                    ]}
                  />
                </Field>
              )}
              {required.map((field) => (
                <div key={field.id} role="group" aria-label={field.name} className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium text-ink-2">{field.name}, for rows without one (required)</span>
                  <CustomFieldRenderer
                    field={field as unknown as CustomField}
                    value={defaults[field.id] ?? ""}
                    onChange={(v) => setDefaults((prev) => ({ ...prev, [field.id]: v }))}
                  />
                </div>
              ))}
              <Field label="Label for everything imported" hint="Optional. Makes these issues easy to find again." error={labelError}>
                <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="import" />
              </Field>
            </section>
          )}

          <section aria-labelledby="import-preview" className="flex flex-col gap-3">
            <h2 id="import-preview" className="text-sm font-semibold text-ink">
              Preview
            </h2>
            {!hasTitle ? (
              <p className="text-[13px] text-ink-2">Choose which column holds the title.</p>
            ) : (
              <>
                {plan.skipped.length > 0 && (
                  <Notes title={`${count(plan.skipped.length, "row")} will be skipped`}>
                    {plan.skipped.map((s) => (
                      <li key={s.line}>
                        Line {s.line}: {s.reason}
                      </li>
                    ))}
                  </Notes>
                )}
                {plan.warnings.length > 0 && (
                  <Notes title="Some things can't be kept">
                    {plan.warnings.map((w) => (
                      <li key={w.text}>
                        {w.text} ({lineList(w.lines)})
                      </li>
                    ))}
                  </Notes>
                )}
                {plan.items.length > 0 && (
                  <div tabIndex={0} role="region" aria-label="First issues" className="overflow-x-auto rounded-card border border-subtle bg-surface">
                    <table className="w-full min-w-[640px] text-left text-[13px]">
                      <thead>
                        <tr className="text-xs text-ink-2">
                          {["Line", "Title", "Status", "Assignee", "Parent"].map((h) => (
                            <th key={h} scope="col" className="border-b border-subtle px-3 py-2 font-medium">
                              {h}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-subtle">
                        {plan.items.slice(0, PREVIEWED).map((item) => (
                          <tr key={item.line}>
                            <td className="px-3 py-1.5 font-mono text-xs text-ink-2">{item.line}</td>
                            <td className="max-w-80 px-3 py-1.5">
                              <span className="flex items-center gap-1.5">
                                <IssueTypeIcon type={item.type} className="h-4 w-4 shrink-0" />
                                <span className="truncate text-ink">{item.title}</span>
                              </span>
                            </td>
                            <td className="px-3 py-1.5 text-ink-2">{item.status ? prettifyStatusName(item.status) : "As new"}</td>
                            <td className="px-3 py-1.5 text-ink-2">{context.users.find((u) => u.id === item.assigneeId)?.name ?? "Unassigned"}</td>
                            <td className="px-3 py-1.5 text-ink-2">{item.parentLine !== undefined ? `Line ${item.parentLine}` : (item.parentKey ?? "–")}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                {plan.items.length > PREVIEWED && <p className="text-xs text-ink-2">The first {PREVIEWED} of {plan.items.length.toLocaleString()}.</p>}
              </>
            )}
          </section>

          <div className="flex items-center gap-3 pb-6">
            <Button variant="primary" disabled={!hasTitle || !plan.items.length || !!labelError || progress !== null} onClick={run}>
              Import {count(plan.items.length)}
            </Button>
            {progress !== null && (
              <span role="status" className="flex items-center gap-2 text-[13px] text-ink-2">
                <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
                {progress.toLocaleString()} of {plan.items.length.toLocaleString()} done. Keep this page open.
              </span>
            )}
          </div>
        </>
      )}
    </>
  );
}

function Notes({ title, children }: { title: string; children: React.ReactNode[] }) {
  return (
    <div className="rounded-card border border-subtle bg-warning-soft px-3 py-2.5 text-xs text-ink">
      <p className="font-medium">{title}</p>
      <ul className="mt-1 flex max-h-48 flex-col gap-0.5 overflow-y-auto">
        {children.slice(0, LISTED)}
        {children.length > LISTED && <li>and {children.length - LISTED} more</li>}
      </ul>
    </div>
  );
}
