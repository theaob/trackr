import type { Metadata } from "next";
import { findPasswordReset } from "@/lib/auth/accountLinks";
import LinkPage from "@/components/auth/LinkPage";
import ResetPasswordView from "@/components/auth/ResetPasswordView";

export const dynamic = "force-dynamic";
// The address is a key to an account, so it isn't passed on or indexed.
export const metadata: Metadata = { title: "Choose a new password", referrer: "no-referrer", robots: { index: false } };

export default async function ResetPasswordPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const reset = await findPasswordReset(token);
  if (!reset) {
    return (
      <LinkPage title="This link can't be used" link={{ href: "/login", label: "Go to sign in" }}>
        It has expired or was already used. Use &ldquo;Forgot it?&rdquo; on the sign-in page, or ask an administrator for a new one.
      </LinkPage>
    );
  }
  return <ResetPasswordView token={token} email={reset.user.email} />;
}
