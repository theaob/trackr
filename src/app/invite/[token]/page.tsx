import type { Metadata } from "next";
import { findInvitation } from "@/lib/auth/accountLinks";
import { getCurrentUser } from "@/lib/auth/session";
import AcceptInvitationView from "@/components/auth/AcceptInvitationView";
import LinkPage from "@/components/auth/LinkPage";

export const dynamic = "force-dynamic";
// The address is a key to an account, so it isn't passed on or indexed.
export const metadata: Metadata = { title: "Join Tamam", referrer: "no-referrer", robots: { index: false } };

export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const [invitation, user] = await Promise.all([findInvitation(token), getCurrentUser()]);
  if (!invitation) {
    return (
      <LinkPage title="This invitation can't be used" link={{ href: "/login", label: "Go to sign in" }}>
        It has expired, was withdrawn or was already used. Ask whoever invited you for a new one.
      </LinkPage>
    );
  }
  if (user) {
    return (
      <LinkPage title="You're already signed in" link={{ href: "/home", label: "Go to Tamam" }}>
        {`You're signed in as ${user.name}. This invitation is for a new account for ${invitation.email}: to use it, sign out and open the link again.`}
      </LinkPage>
    );
  }
  return (
    <AcceptInvitationView
      token={token}
      email={invitation.email}
      invitedBy={invitation.invitedBy?.name ?? null}
      project={invitation.project && !invitation.project.archivedAt ? invitation.project.name : null}
    />
  );
}
