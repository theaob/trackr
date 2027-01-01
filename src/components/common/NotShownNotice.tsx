import Link from "next/link";

/** Says how many issues a long list leaves out, and where all of them are. */
export default function NotShownNotice({ count, href, where }: { count: number; href: string; where: string }) {
  if (count <= 0) return null;
  return (
    <p role="status" className="my-2 rounded-control bg-warning-soft px-3 py-2 text-xs text-warning">
      {count.toLocaleString()} more {count === 1 ? "issue isn't" : "issues aren't"} shown {where}.{" "}
      <Link prefetch={false} href={href} className="font-medium underline">
        See them all
      </Link>
    </p>
  );
}
