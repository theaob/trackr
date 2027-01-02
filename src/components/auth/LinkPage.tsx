import React from "react";
import Link from "next/link";
import { TamamLogo } from "@/components/common/TamamLogo";

/** The pages a link from an email opens, outside the app itself: one card under the logo. */
export default function LinkPage({ title, link, children }: { title: string; link?: { href: string; label: string }; children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen w-full flex-col items-center justify-center gap-6 bg-surface-sunk p-4">
      <TamamLogo size="lg" />
      <main className="w-full max-w-md space-y-4 rounded-card border border-subtle bg-surface p-6 shadow-raised">
        <h1 className="text-lg font-semibold text-ink">{title}</h1>
        {typeof children === "string" || link ? <p className="text-[13px] text-ink-2">{children}</p> : children}
        {link && (
          <Link prefetch={false} href={link.href} className="inline-flex text-[13px] font-medium text-accent hover:underline">
            {link.label}
          </Link>
        )}
      </main>
    </div>
  );
}
