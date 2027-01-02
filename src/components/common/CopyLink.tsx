"use client";

import React, { useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Field, Input } from "@/components/ui/Field";
import { copyText } from "@/lib/copyText";

/** A link to pass on, with a button that copies it. `path` is completed with the address Tamam is open at. */
export default function CopyLink({ label, path, hint }: { label: string; path: string; hint?: string }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  const link = `${window.location.origin}${path}`;

  const copy = async () => {
    setCopied(await copyText(link));
    setTimeout(() => setCopied(null), 2500);
  };

  return (
    <div className="flex items-start gap-2">
      <Field label={label} hint={hint} className="min-w-0 flex-1">
        <Input readOnly value={link} onFocus={(e) => e.currentTarget.select()} className="font-mono text-xs" />
      </Field>
      <Button onClick={copy} className="mt-[22px]">
        {copied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
        <span aria-live="polite">{copied ? "Copied" : copied === false ? "Select and copy it" : "Copy link"}</span>
      </Button>
    </div>
  );
}
