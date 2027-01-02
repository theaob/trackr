import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";

// Every function exported from a "use server" file can be called over HTTP by
// anyone, signed in or not, whether or not the UI ever calls it. So each one
// has to check access itself, or be listed here with the reason it needn't.
const UNCHECKED: Record<string, string> = {
  "auth.ts:isSelfRegistrationOpen": "public: the sign-in page asks",
  "auth.ts:getSessionUser": "returns only the caller",
  "auth.ts:registerUser": "public: checks that registration is open",
  "auth.ts:loginWithCredentials": "public: signs in",
  "auth.ts:logout": "ends only the caller's session",
  "auth.ts:getSsoPublicConfig": "public: the sign-in page asks",
  "invitations.ts:acceptInvitation": "public: the invitation link is the permission",
  "issues.ts:getMatchingIssueIds": "issueQuery checks",
  "issues.ts:getPaginatedIssues": "issueQuery checks",
  "passwordReset.ts:canResetPasswordByEmail": "public: the sign-in page asks",
  "passwordReset.ts:requestPasswordReset": "public: says the same whoever it is for",
  "passwordReset.ts:resetPassword": "public: the reset link is the permission",
  "home.ts:getMyOpenIssueCount": "the caller's own issues",
  "home.ts:getHomeData": "the caller's own issues",
  "bulkIssues.ts:bulkDeleteIssues": "calls deleteIssue for each issue",
  "search.ts:searchSpotlightPeople": "checks for a signed-in user",
  "setup.ts:isSetupNeeded": "public: first run",
  "setup.ts:completeSetup": "public: only works before the first user exists",
  "sprints.ts:reorderBacklogIssue": "calls a checked action",
  "sprints.ts:renameSprint": "calls a checked action",
  "system.ts:getGitCommitHash": "public: the running version",
  "webhooks.ts:validateWebhookJql": "parses its input, reads nothing",
};

const CHECK = /\b(require\w+|canAccessProject|checkProjectPermission|accessibleProjectIds|listedProjectIds)\(/;
const SRC = path.resolve("src");

function serverActionFiles(): string[] {
  return (fs.readdirSync(SRC, { recursive: true }) as string[])
    .filter((f) => /\.tsx?$/.test(f) && !f.includes("__tests__"))
    .filter((f) => /^\s*["']use server["']/.test(fs.readFileSync(path.join(SRC, f), "utf8")));
}

describe("server actions", () => {
  it("check access, or are listed as not needing to", () => {
    const files = serverActionFiles();
    expect(files.length).toBeGreaterThan(10);

    const unchecked = files.flatMap((file) =>
      fs
        .readFileSync(path.join(SRC, file), "utf8")
        .split(/^export async function /m)
        .slice(1)
        .filter((body) => !CHECK.test(body))
        .map((body) => `${path.basename(file)}:${body.match(/^\w+/)![0]}`)
    );
    expect(unchecked.sort()).toEqual(Object.keys(UNCHECKED).sort());
  });

  it("are behind pages that turn away whoever can't see the project, as its layout leaves that to them", () => {
    const pages = (fs.readdirSync(path.join(SRC, "app/projects/[projectKey]"), { recursive: true }) as string[]).filter((f) => f.endsWith("page.tsx"));
    expect(pages.length).toBeGreaterThan(7);
    for (const page of pages) {
      expect(fs.readFileSync(path.join(SRC, "app/projects/[projectKey]", page), "utf8"), page).toMatch(/if \(!project\) (return denyPageAccess\(|notFound\(\))/);
    }
  });

  it("don't include sending webhooks", async () => {
    const actions = await import("@/lib/actions/webhooks");
    expect(Object.keys(actions)).not.toContain("triggerWebhooks");
    expect(Object.keys(actions)).not.toContain("deliverWebhook");
  });
});
