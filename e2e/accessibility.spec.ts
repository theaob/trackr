import { createHmac } from "crypto";
import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { startFakeMailServer } from "../src/test/fakeMailServer";

// axe-core against the pages every install sees first: setup, sign-in and
// Projects. Serious and critical findings fail the run; the rest are listed.
// One browser page walks a fresh install through setup, so the steps share it.

const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

async function checkWithAxe(page: Page, name: string, include?: string) {
  // After an action Next swaps the <title> for a fresh one, and on a busy machine it's missing for
  // up to a third of a second in between. One that never comes back still fails, here.
  await expect(page).toHaveTitle(/\S/);
  const builder = new AxeBuilder({ page }).withTags(WCAG_TAGS);
  if (include) builder.include(include);
  const results = await builder.analyze();
  // A board card is named by its key and title on purpose. The rule wants all the text on it in the
  // name, which would read out every label, date and point count for each card passed.
  for (const v of results.violations) {
    if (v.id === "label-content-name-mismatch") v.nodes = v.nodes.filter((n) => !/^<div .*role="button".* aria-label="[A-Z0-9]+-\d+: /.test(n.html));
  }
  const blocking = results.violations.filter((v) => v.nodes.length > 0 && (v.impact === "serious" || v.impact === "critical"));
  const report = (list: typeof results.violations) =>
    list
      .map(
        (v) =>
          `[${v.impact}] ${v.id}: ${v.help}\n` +
          v.nodes
            .slice(0, 8)
            .map((n) => `    ${n.target.join(" ")}  ${n.any[0]?.message ?? n.failureSummary?.split("\n")[1] ?? ""}`.trimEnd())
            .join("\n")
      )
      .join("\n");
  const minor = results.violations.filter((v) => v.nodes.length > 0 && !blocking.includes(v));
  if (minor.length) console.log(`${name}: ${minor.length} minor finding(s)\n${report(minor)}`);
  // Soft, so one run reports every page rather than stopping at the first.
  expect.soft(report(blocking), `${name} has serious accessibility problems`).toBe("");
}

/** Switches the page's theme the way the account menu does, without a reload. */
async function setTheme(page: Page, theme: "light" | "dark") {
  await page.evaluate((t) => {
    localStorage.setItem("tamam:theme", t);
    window.dispatchEvent(new Event("tamam:appearance"));
  }, theme);
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
}

/** Every check runs in the light theme and again in the dark one. */
async function expectNoSeriousViolations(page: Page, name: string, include?: string) {
  // A whole page has one main heading: the page's own, or the breadcrumb's where it has none.
  if (!include) expect.soft(await page.locator("h1").count(), `${name} should have one h1`).toBe(1);
  await checkWithAxe(page, name, include);
  await setTheme(page, "dark");
  await checkWithAxe(page, `${name} (dark)`, include);
  await setTheme(page, "light");
}

test.describe.serial("accessibility", () => {
  let context: BrowserContext;
  let page: Page;

  test.beforeAll(async ({ browser }, testInfo) => {
    // Menus and dialogs fade in; with reduced motion the app skips that, so
    // axe never catches one half transparent and reports contrast the
    // finished page doesn't have.
    context = await browser.newContext({ baseURL: testInfo.project.use.baseURL, reducedMotion: "reduce" });
    page = await context.newPage();
  });

  test.afterAll(async () => {
    await context.close();
  });

  test("setup", async () => {
    await page.goto("/setup");
    await expect(page.getByRole("heading", { name: /Welcome/ })).toBeVisible();
    expect(await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(true);
    await expectNoSeriousViolations(page, "Setup");

    await page.getByLabel("Full name").fill("Ada Lovelace");
    await page.getByLabel("Email address").fill("ada@example.com");
    await page.getByLabel("Password").fill("correct horse battery");
    await page.getByLabel("Project name").fill("Apollo");
    await page.getByLabel("Project key").fill("APOLLO");
    await page.getByRole("button", { name: "Complete setup" }).click();
    await page.waitForURL(/\/projects/);
  });

  test("projects", async () => {
    await page.goto("/projects");
    await expect(page.getByRole("link", { name: /Apollo/ }).first()).toBeVisible();
    await expectNoSeriousViolations(page, "Projects");
  });

  test("Home, Inbox and the shell around a page", async () => {
    // Signed-in people land on Home.
    await page.goto("/");
    await page.waitForURL(/\/home/);
    await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Assigned to you" })).toBeVisible();
    await expectNoSeriousViolations(page, "Home");

    await page.getByRole("link", { name: /^Inbox/ }).click();
    await page.waitForURL(/\/inbox/);
    await expect(page.getByText(/Your inbox is empty|Mark all as read/).first()).toBeVisible();
    await expectNoSeriousViolations(page, "Inbox");

    await page.goto("/projects");
    await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toBeVisible();
    await expectNoSeriousViolations(page, "Projects in the shell");

    // The account dialogs and the shortcuts list.
    await page.getByRole("button", { name: /Ada Lovelace/ }).click();
    await page.getByRole("menuitem", { name: /Password/ }).click();
    // With reduced motion, dialogs appear without fading in (so axe never sees one half drawn).
    expect(await page.getByRole("dialog").evaluate((el) => getComputedStyle(el).animationName)).toBe("none");
    await expectNoSeriousViolations(page, "Password and sessions dialog", "[role=dialog]");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: /Ada Lovelace/ }).click();
    await page.getByRole("menuitem", { name: /access tokens/i }).click();
    await page.getByRole("dialog").getByRole("button", { name: "New token" }).click();
    await expect(page.getByRole("dialog", { name: "New personal access token" })).toBeVisible();
    await expectNoSeriousViolations(page, "New token dialog", "[role=dialog]");
    await page.keyboard.press("Escape");
    await page.locator("body").press("?");
    await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
    await expectNoSeriousViolations(page, "Keyboard shortcuts dialog", "[role=dialog]");
    await page.keyboard.press("Escape");
  });

  test("an issue: its page, the side panel and an old link", async () => {
    await page.goto("/projects/APOLLO/backlog");
    await page.keyboard.press("c");
    const create = page.getByRole("dialog", { name: "Create issue" });
    await create.getByRole("textbox", { name: "Title" }).fill("Check the issue view");
    await expectNoSeriousViolations(page, "Create issue dialog", "[role=dialog]");
    await create.getByRole("button", { name: "Create", exact: true }).click();
    await expect(create).toBeHidden();
    await expect(page.getByText("Check the issue view").filter({ visible: true }).first()).toBeVisible();

    await page.goto("/projects/APOLLO/issues/APOLLO-1");
    await expect(page.getByRole("heading", { level: 1, name: "Check the issue view" })).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Status" })).toBeVisible();
    await expectNoSeriousViolations(page, "Issue page");

    // Well over the 1 MB Next lets a server action take by default.
    const png = Buffer.concat([
      Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"),
      Buffer.alloc(24 * 1024 * 1024),
    ]);
    await page.locator("input[type=file][multiple]").setInputFiles({ name: "large.png", mimeType: "image/png", buffer: png });
    await expect(page.getByRole("img", { name: "large.png" })).toBeVisible();
    await expectNoSeriousViolations(page, "Issue page with an image attached");

    // S opens the status picker from anywhere on the page.
    await page.getByRole("heading", { level: 1, name: "Check the issue view" }).focus();
    await page.keyboard.press("s");
    await expect(page.getByRole("listbox")).toBeVisible();
    await expectNoSeriousViolations(page, "Issue page, status picker open");
    await page.keyboard.press("Escape");

    // Links from before issues had their own page land on it.
    await page.goto("/projects/APOLLO/board?selectedIssue=APOLLO-1");
    await page.waitForURL(/\/projects\/APOLLO\/issues\/APOLLO-1$/);

    await page.goto("/projects/APOLLO/backlog");
    await page.getByText("Check the issue view").filter({ visible: true }).first().click();
    const panel = page.getByRole("dialog", { name: /APOLLO-1/ });
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("heading", { name: "Check the issue view", exact: true })).toBeVisible();
    // Just the panel: the backlog behind it isn't covered yet (its redesign is Phase 3).
    await expectNoSeriousViolations(page, "Issue panel", "[role=dialog]");
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
  });

  test("backlog and board: plan, start and move with menus", async () => {
    await page.goto("/projects/APOLLO/backlog");
    await expect(page.getByRole("heading", { level: 1, name: "Backlog" })).toBeVisible();
    await expectNoSeriousViolations(page, "Backlog");

    // Another order is only a way of looking at it.
    const sortBy = async (order: string) => {
      await page.getByLabel("Sort by").click();
      await page.getByRole("option", { name: order }).click();
    };
    await sortBy("Priority");
    await expectNoSeriousViolations(page, "Backlog, sorted by priority");
    await sortBy("Team's order");

    await page.getByRole("button", { name: "Create sprint" }).click();
    const sprint = page.getByRole("region", { name: "Sprint 1" });
    await expect(sprint).toBeVisible();

    // Plan the issue with its row menu rather than by dragging.
    await page.getByRole("button", { name: "Actions for APOLLO-1" }).click();
    await page.getByRole("menuitem", { name: "Sprint 1" }).click();
    await expect(sprint.getByText("Check the issue view")).toBeVisible();

    await sprint.getByRole("button", { name: "Start sprint" }).click();
    const start = page.getByRole("dialog", { name: "Start Sprint 1" });
    await expect(start).toBeVisible();
    await expectNoSeriousViolations(page, "Start sprint dialog", "[role=dialog]");
    await start.getByRole("button", { name: "Start sprint" }).click();
    await expect(start).toBeHidden();

    await page.goto("/projects/APOLLO/board");
    await expect(page.getByRole("heading", { level: 1, name: "Sprint 1" })).toBeVisible();
    const card = (column: string) => page.getByRole("region", { name: column }).getByRole("button", { name: /^APOLLO-1:/ });
    await expect(card("To Do")).toBeVisible();
    await expectNoSeriousViolations(page, "Board");

    // Moving a card never needs dragging: its menu offers the columns the workflow allows.
    await page.getByRole("button", { name: "Actions for APOLLO-1" }).click();
    await expect(page.getByRole("menu")).toBeVisible();
    await expectNoSeriousViolations(page, "Board, card menu open");
    await page.getByRole("menuitem", { name: "In Progress" }).click();
    await expect(card("In Progress")).toBeVisible();
    await page.reload();
    await expect(card("In Progress")).toBeVisible();

    // The keyboard: Space lifts the card, an arrow moves it, Space drops it.
    // Pressed again if the page, just reloaded, wasn't listening yet.
    await expect(async () => {
      await card("In Progress").focus();
      await page.keyboard.press("Space");
      await expect(page.getByText(/You have lifted an item/)).toBeAttached({ timeout: 500 });
    }).toPass();
    await page.keyboard.press("ArrowRight");
    await page.waitForTimeout(400);
    await page.keyboard.press("Space");
    await expect(card("In Review")).toBeVisible();

    // And the mouse.
    const from = await card("In Review").boundingBox();
    const to = await page.getByRole("region", { name: "Done" }).boundingBox();
    if (!from || !to) throw new Error("board not laid out");
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    for (let step = 1; step <= 12; step++) {
      await page.mouse.move(from.x + ((to.x + to.width / 2 - from.x) * step) / 12, from.y + from.height / 2 + step, { steps: 2 });
    }
    await page.mouse.up();
    await expect(card("Done")).toBeVisible();
    await page.reload();
    await expect(card("Done")).toBeVisible();
  });

  test("issues: views, chips, TQL and a saved view", async () => {
    await page.goto("/projects/APOLLO/issues");
    await expect(page.getByRole("heading", { level: 1, name: "Issues" })).toBeVisible();
    await expect(page.getByRole("list", { name: "Issues" }).getByText("Check the issue view")).toBeVisible();
    await expectNoSeriousViolations(page, "Issues, split");

    await page.getByRole("button", { name: "Table" }).click();
    await expect(page.getByRole("table")).toBeVisible();
    await expectNoSeriousViolations(page, "Issues, table");

    // Every old preset is a view.
    await page.getByRole("button", { name: /choose a view/ }).click();
    for (const name of ["All issues", "My open issues", "Reported by me", "Recently updated", "Done", "High priority"]) {
      await expect(page.getByRole("menuitemcheckbox", { name })).toBeVisible();
    }
    await expectNoSeriousViolations(page, "Issues, views menu");
    await page.getByRole("menuitemcheckbox", { name: "Reported by me" }).click();
    await expect(page).toHaveURL(/view=preset-reported/);
    await expect(page.getByRole("table").getByText("Check the issue view")).toBeVisible();

    // A chip writes TQL, and the TQL reads back into chips.
    const filters = page.getByRole("group", { name: "Filters" });
    await filters.getByRole("button", { name: /^Type/ }).click();
    await page.getByRole("menuitemcheckbox", { name: "Bug" }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByText("No issues match these filters.")).toBeVisible();
    await filters.getByRole("button", { name: "Edit as TQL" }).click();
    const tql = page.getByRole("combobox", { name: "TQL query" });
    await expect(tql).toHaveValue(/type = "BUG"/);
    await expectNoSeriousViolations(page, "Issues, TQL");
    await tql.fill('project = "APOLLO" AND reporter = currentUser() ORDER BY created DESC');
    await tql.press("Enter");
    await expect(page.getByRole("table").getByText("Check the issue view")).toBeVisible();
    await page.getByRole("button", { name: "Filters" }).click();
    await expect(filters.getByRole("button", { name: "Reporter: Me" })).toBeVisible();

    // Save it as a view of your own; it's there after a reload.
    await page.getByRole("button", { name: /choose a view/ }).click();
    await page.getByRole("menuitem", { name: "Save as a new view…" }).click();
    const dialog = page.getByRole("dialog", { name: "Save as a new view" });
    await dialog.getByLabel("Name").fill("Mine, newest first");
    await expectNoSeriousViolations(page, "Save view dialog", "[role=dialog]");
    await dialog.getByRole("button", { name: "Save view" }).click();
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(/view=/);
    await page.reload();
    await expect(page.getByRole("button", { name: /Mine, newest first/ })).toBeVisible();
    await expect(page.getByRole("list", { name: "Issues" }).getByText("Check the issue view")).toBeVisible();
  });

  test("appearance and phones: the account menu, the tab bar, the first card", async () => {
    await page.goto("/home");

    // Theme and density from the account menu apply at once, without a reload.
    await page.getByRole("button", { name: /Ada Lovelace/ }).click();
    await page.getByRole("menuitemradio", { name: "Dark" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    // Compact is the default until someone picks Comfortable.
    await expect(page.getByRole("menuitemradio", { name: "Compact" })).toHaveAttribute("aria-checked", "true");
    await page.getByRole("menuitemradio", { name: "Comfortable" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-density", "comfortable");
    await expectNoSeriousViolations(page, "Account menu");
    await page.getByRole("menuitemradio", { name: "Compact" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-density", "compact");
    await page.getByRole("menuitemradio", { name: "Match system" }).click();
    await page.keyboard.press("Escape");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

    // A 390-pixel phone: the rail is a tab bar and the first card shows without scrolling.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/home");
    const assigned = page.getByRole("region", { name: "Assigned to you" });
    await expect(assigned).toBeVisible();
    // The tab bar has the Inbox, so the bell is only on wider screens.
    await expect(page.getByRole("button", { name: /^Notifications/ })).toBeHidden();
    // Nothing runs off the side of the phone.
    expect((await assigned.boundingBox())!.x + (await assigned.boundingBox())!.width).toBeLessThanOrEqual(390);
    await expectNoSeriousViolations(page, "Home (phone)");

    await page.goto("/projects/APOLLO/board");
    const tabs = page.getByRole("navigation", { name: "Main" });
    await expect(tabs.getByRole("link", { name: "Board" })).toHaveAttribute("aria-current", "page");
    const firstCard = page.locator('[data-rfd-draggable-id]').first();
    await expect(firstCard).toBeVisible();
    const box = await firstCard.boundingBox();
    const bar = await tabs.boundingBox();
    expect(box && bar && box.y + box.height <= bar.y).toBe(true);
    await expectNoSeriousViolations(page, "Board (phone)");

    await page.goto("/projects/APOLLO/issues/APOLLO-1");
    const chips = page.getByRole("group", { name: "Main properties" });
    await expect(chips).toBeVisible();
    await expect(page.getByRole("complementary", { name: "Properties" })).toBeHidden();
    await expectNoSeriousViolations(page, "Issue (phone)");
    await chips.getByRole("button", { name: /^Status:/ }).click();
    await expect(page.getByRole("complementary", { name: "Properties" })).toBeVisible();
    await expect(page.getByRole("listbox")).toBeVisible();
    await page.keyboard.press("Escape");

    await tabs.getByRole("button", { name: "More" }).click();
    await expect(page.getByRole("dialog", { name: "Navigation" })).toBeVisible();
    await expectNoSeriousViolations(page, "Navigation sheet (phone)");
    await page.keyboard.press("Escape");

    // Back to a desktop for the tests after this one.
    await page.setViewportSize({ width: 1280, height: 720 });
  });

  test("reports, roadmap and releases", async () => {
    await page.goto("/projects/APOLLO/reports");
    await expect(page.getByRole("heading", { level: 1, name: "Reports" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Burndown and burnup" })).toBeVisible();
    await expectNoSeriousViolations(page, "Reports, overview");
    await page.getByRole("tab", { name: "Velocity" }).click();
    await page.getByRole("button", { name: "Table" }).click();
    await expect(page.getByRole("region", { name: /Velocity by sprint/ })).toBeVisible();
    await expectNoSeriousViolations(page, "Reports, velocity as a table");
    for (const [tab, heading] of [
      ["Cumulative flow", "Cumulative flow"],
      ["Distribution", "Distribution"],
      ["Epic progress", "Epic progress"],
    ]) {
      await page.getByRole("tab", { name: tab }).click();
      await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
      await expectNoSeriousViolations(page, `Reports, ${tab.toLowerCase()}`);
    }

    await page.goto("/projects/APOLLO/roadmap");
    await expect(page.getByRole("heading", { level: 1, name: "Roadmap" })).toBeVisible();
    await expectNoSeriousViolations(page, "Roadmap");

    // ⌘K's "Create release" goes to Releases with the dialog open.
    await page.keyboard.press("ControlOrMeta+k");
    const search = page.getByRole("dialog", { name: "Search issues, pages and projects" });
    await search.getByRole("combobox").fill("create release");
    await search.getByRole("option", { name: /Create release/ }).click();
    await page.waitForURL(/\/projects\/APOLLO\/releases/);
    const create = page.getByRole("dialog", { name: "Create version" });
    await expect(create).toBeVisible();
    await create.getByLabel("Name").fill("1.0");
    await expectNoSeriousViolations(page, "Create version dialog", "[role=dialog]");
    await create.getByRole("button", { name: "Create version" }).click();
    await expect(create).toBeHidden();
    await expect(page.getByRole("heading", { level: 1, name: "Releases" })).toBeVisible();
    await expect(page).not.toHaveURL(/create=1/);
    await expect(page.getByRole("cell", { name: "1.0", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Show the issues in 1.0" }).click();
    await expectNoSeriousViolations(page, "Releases");
    await page.getByRole("button", { name: "More actions for 1.0" }).click();
    await expect(page.getByRole("menuitem", { name: "Release notes" })).toBeVisible();
    await expectNoSeriousViolations(page, "Releases, version menu");
    await page.keyboard.press("Escape");

    // Released, it goes to the archive and back as it was, and takes no issues until it's unreleased.
    const row = page.getByRole("row", { name: /^Hide the issues in 1\.0/ });
    await row.getByRole("button", { name: "Release", exact: true }).click();
    const release = page.getByRole("dialog", { name: /1\.0/ });
    await release.getByRole("button", { name: /^Release/ }).click();
    await expect(release).toBeHidden();
    await expect(row.getByText("Released", { exact: true })).toBeVisible();
    const choose = async (item: string) => {
      await page.getByRole("button", { name: "More actions for 1.0" }).click();
      await page.getByRole("menuitem", { name: item }).click();
    };
    await choose("Archive");
    await expect(row.getByText("Archived", { exact: true })).toBeVisible();
    await choose("Restore");
    await expect(row.getByText("Released", { exact: true })).toBeVisible();
    await choose("Edit…");
    const edit = page.getByRole("dialog", { name: "Edit 1.0" });
    await expect(edit.getByText(/can be taken out of it but not added/)).toBeVisible();
    await expectNoSeriousViolations(page, "Edit released version dialog", "[role=dialog]");
    await edit.getByRole("button", { name: "Cancel" }).click();
    await choose("Mark as unreleased");
    await expect(row.getByText("Unreleased", { exact: true })).toBeVisible();
  });

  test("settings: every section, and the save bar", async ({ browser }, testInfo) => {
    // About thirty axe runs (every section and dialog, in both themes): more than the default 30 s.
    test.setTimeout(90_000);
    // A second person signs up, so Add member has someone to add.
    const otherContext = await browser.newContext({ baseURL: testInfo.project.use.baseURL, reducedMotion: "reduce" });
    const other = await otherContext.newPage();
    await other.goto("/login");
    await other.getByRole("button", { name: "Create account" }).click();
    await other.getByLabel("Full name").fill("Grace Hopper");
    await other.getByLabel("Email").fill("grace@example.com");
    await other.getByLabel("Password").fill("another long password");
    await other.locator("form").getByRole("button", { name: "Create account" }).click();
    await other.waitForURL((url) => !url.pathname.startsWith("/login"));
    await otherContext.close();

    await page.goto("/projects/APOLLO/settings");
    await expect(page.getByRole("heading", { level: 1, name: "Project settings" })).toBeVisible();
    await expectNoSeriousViolations(page, "Settings, details");
    await page.getByLabel("Name").fill("Apollo renamed");
    const bar = page.getByRole("region", { name: "Unsaved changes" });
    await expect(bar).toBeVisible();
    await expectNoSeriousViolations(page, "Settings, unsaved changes");
    await bar.getByRole("button", { name: "Discard" }).click();
    await expect(bar).toBeHidden();
    await expect(page.getByLabel("Name")).toHaveValue("Apollo");

    const nav = page.getByRole("navigation", { name: "Project settings" });
    // Each section, and the dialog it opens.
    const dialogs: Record<string, [string, string]> = {
      Components: ["Create component", "Create component"],
      "Custom fields": ["Create custom field", "Create custom field"],
      Members: ["Add member", "Add a member"],
      Roles: ["Create role", "Create role"],
      Automation: ["New rule", "New rule"],
      Webhooks: ["Create webhook", "Create webhook"],
    };
    for (const section of ["Components", "Labels", "Custom fields", "Issue templates", "Members", "Roles", "Visibility", "Workflow", "Automation", "Webhooks", "GitHub"]) {
      await nav.getByRole("button", { name: new RegExp(`^${section}`) }).click();
      await expect(page.getByRole("heading", { level: 2, name: section, exact: true })).toBeVisible();
      await expectNoSeriousViolations(page, `Settings, ${section.toLowerCase()}`);
      const opens = dialogs[section];
      if (!opens) continue;
      await page.getByRole("button", { name: opens[0], exact: true }).first().click();
      const dialog = page.getByRole("dialog", { name: opens[1] });
      await expect(dialog).toBeVisible();
      await expectNoSeriousViolations(page, `${opens[1]} dialog`, "[role=dialog]");
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
    }
    await nav.getByRole("button", { name: /^Roles/ }).click();
    await page.getByRole("button", { name: "Compare permissions" }).click();
    await expectNoSeriousViolations(page, "Permissions by role dialog", "[role=dialog]");
    await page.keyboard.press("Escape");
    await nav.getByRole("button", { name: /^Webhooks/ }).click();
    await expect(page).toHaveURL(/section=webhooks/);

    // Workflow: a status opens in a side panel; adding one gives it moves both ways.
    await nav.getByRole("button", { name: /^Workflow/ }).click();
    await page.getByRole("button", { name: "Edit To Do" }).click();
    const statusPanel = page.getByRole("dialog", { name: "Edit To Do" });
    await expect(statusPanel).toBeVisible();
    await expectNoSeriousViolations(page, "Edit status panel", "[role=dialog]");
    await statusPanel.getByRole("button", { name: /^Colour:/ }).click();
    await expect(page.getByRole("group", { name: "Colour" })).toBeVisible();
    await expectNoSeriousViolations(page, "Status colours", "[data-radix-popper-content-wrapper]");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(statusPanel).toBeHidden();

    await page.getByRole("button", { name: "Add status", exact: true }).click();
    const addPanel = page.getByRole("dialog", { name: "Add status" });
    await addPanel.getByRole("textbox", { name: /Name/ }).fill("QA");
    await addPanel.getByRole("button", { name: "Add status" }).click();
    await expect(addPanel).toBeHidden();
    await expect(page.getByRole("button", { name: "Edit QA" })).toBeVisible();
    await expect(page.getByRole("checkbox", { name: "Move from QA to Done" })).toBeChecked();
    await expect(page.getByRole("checkbox", { name: "Move from To Do to QA" })).toBeChecked();
    await expectNoSeriousViolations(page, "Settings, workflow with a new status");

    await page.goto("/settings");
    await expect(page.getByRole("heading", { level: 1, name: "System settings" })).toBeVisible();
    const system = page.getByRole("navigation", { name: "System settings" });
    for (const section of ["Users", "Single sign-on", "Email", "Backups", "About this install"]) {
      await system.getByRole("button", { name: section }).click();
      await expect(page.getByRole("heading", { level: 2, name: section, exact: true })).toBeVisible();
      await expectNoSeriousViolations(page, `System settings, ${section.toLowerCase()}`);
    }
  });

  test("automation, a template, and GitHub: set up, then seen on an issue", async () => {
    test.setTimeout(60_000);
    await page.goto("/projects/APOLLO/settings?section=templates");
    await page.getByRole("button", { name: "Bug", exact: true }).click();
    await page.getByPlaceholder(/What new bugs start with/).fill("## Steps to reproduce");
    await page.getByRole("region", { name: "Unsaved changes" }).getByRole("button", { name: /^Save/ }).click();
    await expect(page.getByText("Template saved").first()).toBeVisible();

    const nav = page.getByRole("navigation", { name: "Project settings" });
    await nav.getByRole("button", { name: /^Automation/ }).click();
    await page.getByRole("button", { name: "New rule", exact: true }).click();
    const rule = page.getByRole("dialog", { name: "New rule" });
    await rule.getByLabel(/^Name/).fill("Bugs are urgent");
    await rule.getByLabel(/matching/).fill("type = BUG");
    await rule.getByRole("combobox", { name: "Step 1" }).click();
    await page.getByRole("option", { name: /priority/i }).click();
    await expectNoSeriousViolations(page, "New rule, filled in", "[role=dialog]");
    await rule.getByRole("button", { name: "Create rule" }).click();
    await expect(rule).toBeHidden();
    await expect(page.getByText("Bugs are urgent", { exact: true })).toBeVisible();
    await expectNoSeriousViolations(page, "Settings, a rule");

    await nav.getByRole("button", { name: /^GitHub/ }).click();
    await page.getByRole("button", { name: "Connect GitHub" }).click();
    const address = await page.getByLabel("Payload URL").first().inputValue();
    const secret = await page.getByLabel("Secret", { exact: true }).first().inputValue();
    await expectNoSeriousViolations(page, "Settings, GitHub connected");

    await page.goto("/projects/APOLLO/issues");
    const create = page.getByRole("dialog", { name: "Create issue" });
    // The shortcut only works once the page has loaded its scripts.
    await expect(async () => {
      if (!(await create.isVisible())) await page.keyboard.press("c");
      await expect(create).toBeVisible({ timeout: 1000 });
    }).toPass();
    await create.getByRole("combobox", { name: "Type" }).click();
    await page.getByRole("option", { name: "Bug" }).click();
    await create.getByRole("textbox", { name: "Title" }).fill("Crash on launch");
    await expect(create.locator("textarea")).toHaveValue("## Steps to reproduce");
    await create.getByRole("button", { name: "Create", exact: true }).click();
    await expect(create).toBeHidden();

    await page.goto(`/projects/APOLLO/issues?tql=${encodeURIComponent('title ~ "Crash on launch"')}`);
    const list = page.getByRole("main");
    await expect(list.getByText("Crash on launch").first()).toBeVisible();
    const key = /APOLLO-\d+/.exec((await list.textContent())!)![0];
    const body = JSON.stringify({
      action: "opened",
      repository: { full_name: "acme/app" },
      pull_request: { number: 7, html_url: "https://github.com/acme/app/pull/7", title: `Fix ${key}`, state: "open", user: { login: "octo" }, updated_at: new Date().toISOString() },
    });
    const sent = await page.request.post(address, {
      data: body,
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
      },
    });
    expect(sent.status()).toBe(200);

    await page.goto(`/projects/APOLLO/issues/${key}`);
    await expect(page.getByText("Steps to reproduce").first()).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Priority" })).toContainText("High");
    await expect(page.getByRole("link", { name: `Fix ${key}` })).toBeVisible();
    await page.getByRole("button", { name: "History", exact: true }).click();
    await expect(page.getByText("Automation (Bugs are urgent)")).toBeVisible();
    await expectNoSeriousViolations(page, "Issue page with a pull request");
  });

  test("backups: made, downloaded, deleted", async () => {
    await page.goto("/settings?section=backups");
    await expect(page.getByText("No backups yet.")).toBeVisible();
    await page.getByRole("button", { name: "Back up now" }).click();
    const table = page.getByRole("table", { name: "Backups" });
    await expect(table.getByText("Made by hand")).toBeVisible();
    await expectNoSeriousViolations(page, "Backups, with one");

    const [download] = await Promise.all([page.waitForEvent("download"), table.getByRole("link", { name: /^Download the backup/ }).click()]);
    expect(download.suggestedFilename()).toMatch(/^tamam-\d{8}-\d{6}-manual\.tar\.gz$/);

    await table.getByRole("button", { name: /^Delete the backup/ }).click();
    await page.getByRole("button", { name: "Delete backup" }).click();
    await expect(page.getByText("No backups yet.")).toBeVisible();
  });

  test("deactivating an account, and reactivating it", async () => {
    await page.goto("/settings");
    await page.getByRole("button", { name: "Deactivate Grace Hopper" }).click();
    const dialog = page.getByRole("dialog", { name: "Deactivate Grace Hopper?" });
    await expect(dialog.getByRole("button", { name: "Deactivate" })).toBeEnabled();
    await expectNoSeriousViolations(page, "Deactivate dialog", "[role=dialog]");
    await dialog.getByRole("button", { name: "Deactivate" }).click();
    await expect(dialog).toBeHidden();
    const reactivate = page.getByRole("button", { name: "Reactivate Grace Hopper" });
    await expect(reactivate).toBeVisible();
    await expectNoSeriousViolations(page, "Users, one deactivated");
    await reactivate.click();
    await expect(page.getByRole("button", { name: "Deactivate Grace Hopper" })).toBeVisible();
  });

  test("inviting someone, and resetting a password, with links", async ({ browser }, testInfo) => {
    test.setTimeout(60_000);
    const signedOut = async (link: string) => {
      const guestContext = await browser.newContext({ baseURL: testInfo.project.use.baseURL, reducedMotion: "reduce" });
      const guest = await guestContext.newPage();
      await guest.goto(link);
      return guest;
    };

    await page.goto("/settings");
    await page.getByRole("button", { name: "Invite someone" }).click();
    const invite = page.getByRole("dialog", { name: "Invite someone" });
    await expectNoSeriousViolations(page, "Invite dialog", "[role=dialog]");
    await invite.getByLabel(/^Email/).fill("hedy@example.com");
    await invite.getByRole("combobox", { name: "Add to a project" }).click();
    await page.getByRole("option", { name: "Apollo" }).click();
    await invite.getByRole("button", { name: "Create link" }).click();
    const ready = page.getByRole("dialog", { name: "Invitation ready" });
    const inviteLink = await ready.getByLabel("Invitation link").inputValue();
    await expectNoSeriousViolations(page, "Invitation link", "[role=dialog]");
    await ready.getByRole("button", { name: "Done" }).click();
    await expect(page.getByRole("list", { name: "Open invitations" })).toContainText("hedy@example.com");
    await expectNoSeriousViolations(page, "Users, with an invitation");

    const hedy = await signedOut(inviteLink);
    await expect(hedy.getByRole("heading", { name: "Create your account" })).toBeVisible();
    await expectNoSeriousViolations(hedy, "Accept an invitation");
    await hedy.getByLabel(/^Full name/).fill("Hedy Lamarr");
    await hedy.getByLabel(/^Password/).fill("frequency hopping");
    await hedy.getByRole("button", { name: "Create account" }).click();
    await hedy.waitForURL(/\/projects\/APOLLO\/board/);
    await hedy.context().close();
    const late = await signedOut(inviteLink);
    await expect(late.getByRole("heading", { name: "This invitation can't be used" })).toBeVisible();
    await expectNoSeriousViolations(late, "A used invitation");
    await late.context().close();

    await page.goto("/settings");
    await page.getByRole("button", { name: "Reset Grace Hopper's password" }).click();
    await page.getByRole("button", { name: "Create link" }).click();
    const resetLink = await page.getByLabel("Reset link").inputValue();
    await expectNoSeriousViolations(page, "Reset link", "[role=dialog]");
    await page.getByRole("button", { name: "Done" }).click();
    const grace = await signedOut(resetLink);
    await grace.getByLabel(/^New password/).fill("a brand new password");
    await grace.getByLabel(/^Repeat new password/).fill("a brand new password");
    await expectNoSeriousViolations(grace, "Choose a new password");
    await grace.getByRole("button", { name: "Save and sign in" }).click();
    await grace.waitForURL(/\/home/);
    await grace.context().close();
  });

  test("email: the server, a test, a forgotten password, and who gets what", async ({ browser }, testInfo) => {
    test.setTimeout(60_000);
    const mail = await startFakeMailServer();
    try {
      await page.goto("/settings?section=email");
      await page.getByLabel(/^Mail server/).fill("127.0.0.1");
      await page.getByRole("combobox", { name: "Encryption" }).click();
      await page.getByRole("option", { name: /^Not encrypted/ }).click();
      await page.getByLabel(/^Port/).fill(String(mail.port));
      await page.getByLabel(/^Send from/).fill("tamam@example.com");
      await page.getByRole("checkbox", { name: "Send email" }).check();
      await expectNoSeriousViolations(page, "Email settings, unsaved");
      await page.getByRole("button", { name: "Save changes" }).click();
      await page.getByRole("button", { name: "Send a test email" }).click();
      await expect(page.getByText("Test email sent")).toBeVisible();
      expect(mail.received).toMatchObject([{ from: "tamam@example.com", to: "ada@example.com" }]);

      const guestContext = await browser.newContext({ baseURL: testInfo.project.use.baseURL, reducedMotion: "reduce" });
      const guest = await guestContext.newPage();
      await guest.goto("/login");
      await guest.getByLabel("Email").fill("grace@example.com");
      await guest.getByRole("button", { name: "Forgot it?" }).click();
      await expectNoSeriousViolations(guest, "Forgot password");
      await guest.getByRole("button", { name: "Email me a link" }).click();
      await expect(guest.getByRole("status").filter({ hasText: "If grace@example.com has an account" })).toBeVisible();
      await expect.poll(() => mail.received.length).toBe(2);
      const link = mail.received[1].body.match(/http\S+\/reset-password\/[\w-]{43}/)![0];
      await guest.goto(link);
      await expect(guest.getByRole("heading", { name: "Choose a new password" })).toBeVisible();
      await guestContext.close();

      await page.goto("/inbox?emails=1");
      const choices = page.getByRole("dialog", { name: "Email notifications" });
      await expect(choices.getByRole("switch", { name: "Mentions" })).toBeChecked();
      await expectNoSeriousViolations(page, "Email notifications dialog", "[role=dialog]");
      await choices.getByRole("switch", { name: "Comments" }).click();
      await choices.getByRole("button", { name: "Done" }).click();
      await page.getByRole("button", { name: "Email notifications" }).click();
      await expect(choices.getByRole("switch", { name: "Comments" })).toBeChecked();

      await page.goto("/settings?section=email");
      await page.getByRole("checkbox", { name: "Send email" }).uncheck();
      await page.getByRole("button", { name: "Save changes" }).click();
      await expect(page.getByText("Email settings saved")).toBeVisible();
    } finally {
      await mail.close();
    }
  });

  test("changing your name", async () => {
    const rename = async (from: string, to: string) => {
      await page.getByRole("button", { name: new RegExp(from) }).click();
      await page.getByRole("menuitem", { name: "Change name" }).click();
      const dialog = page.getByRole("dialog", { name: "Change your name" });
      await dialog.getByLabel(/^Name/).fill(to);
      await expectNoSeriousViolations(page, "Change name dialog", "[role=dialog]");
      await dialog.getByRole("button", { name: "Save" }).click();
      await expect(dialog).toBeHidden();
      await expect(page.getByRole("button", { name: new RegExp(to) })).toBeVisible();
    };
    await page.goto("/inbox");
    await rename("Ada Lovelace", "Ada King");
    await rename("Ada King", "Ada Lovelace");
  });

  test("archiving a project, and restoring it", async () => {
    await page.goto("/projects/APOLLO/settings");
    await page.getByRole("button", { name: "Archive", exact: true }).click();
    await page.getByRole("button", { name: "Archive project" }).click();
    const banner = page.getByText("This project is archived.");
    await expect(banner).toBeVisible();
    await expectNoSeriousViolations(page, "Settings, archived project");
    await page.goto("/projects/APOLLO/board");
    await expect(banner).toBeVisible();
    await expectNoSeriousViolations(page, "Board, archived project");

    await page.goto("/projects");
    await page.getByRole("button", { name: /^Archived/ }).click();
    await expect(page.getByRole("link", { name: /Apollo/ }).first()).toBeVisible();
    await expectNoSeriousViolations(page, "Projects, archived");

    await page.goto("/projects/APOLLO/board");
    await page.getByRole("button", { name: "Restore project" }).click();
    await expect(banner).toBeHidden();
  });

  test("many issues: imported, changed at once, copied and moved, then their project deleted", async () => {
    // About thirty axe runs, in both themes.
    test.setTimeout(90_000);
    await page.goto("/projects/APOLLO/issues");
    await page.getByRole("button", { name: "Import CSV" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Import issues" })).toBeVisible();
    await expectNoSeriousViolations(page, "Import, before a file");
    await page.getByLabel("CSV file").setInputFiles({
      name: "old.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("Key,Summary,Issue Type,Assignee,Parent\nX-2,Pack the parachute,Task,Nobody Known,X-1\nX-1,Landing,Story,Ada Lovelace,\nX-3,Fold it,Bug,,\n,,Task,,\n"),
    });
    await expect(page.getByText("1 row will be skipped")).toBeVisible();
    await expect(page.getByText(/“Nobody Known” isn't in this project/)).toBeVisible();
    await page.getByLabel("Label for everything imported").fill("old");
    await expectNoSeriousViolations(page, "Import, preview");
    await page.getByRole("button", { name: "Import 3 issues" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Imported 3 issues" })).toBeFocused();
    await expectNoSeriousViolations(page, "Import, done");
    await page.getByRole("link", { name: "See the imported issues" }).click();

    // Shift-click takes the rows between; the change can be undone.
    await page.getByRole("button", { name: "Table" }).click();
    const boxes = page.getByRole("checkbox", { name: /^Select APOLLO-/ });
    await expect(boxes).toHaveCount(3);
    await boxes.nth(0).click();
    await boxes.nth(2).click({ modifiers: ["Shift"] });
    const toolbar = page.getByRole("toolbar", { name: "Selected issues" });
    await expect(toolbar.getByText("3 selected")).toBeVisible();
    await expectNoSeriousViolations(page, "Issues, selected");
    await toolbar.getByRole("button", { name: "Edit fields…" }).click();
    const edit = page.getByRole("dialog", { name: "Edit 3 issues" });
    await edit.getByRole("checkbox", { name: "Priority" }).check();
    await edit.getByRole("combobox", { name: "Priority" }).click();
    await page.getByRole("option", { name: "Highest" }).click();
    await edit.getByRole("checkbox", { name: "Due date" }).check();
    await edit.getByLabel("Due date", { exact: true }).last().fill("2031-05-01");
    await expectNoSeriousViolations(page, "Edit several issues dialog", "[role=dialog]");
    await edit.getByRole("button", { name: "Change 2 fields on 3 issues" }).click();
    await expect(page.getByText("Changed 3 issues")).toBeVisible();
    await expect(page.getByRole("row").getByText("Highest")).toHaveCount(3);
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(page.getByText("Put back 3 issues")).toBeVisible();
    await expect(page.getByRole("row").getByText("Highest")).toHaveCount(0);

    // A second project to move them to.
    await page.goto("/projects");
    await page.getByRole("button", { name: /Create project|New project/ }).first().click();
    const create = page.getByRole("dialog");
    await create.getByLabel("Name").fill("Orion");
    await create.getByRole("button", { name: "Create project" }).click();
    await page.waitForURL(/\/projects\/ORI/);
    const key = new URL(page.url()).pathname.split("/")[2];

    await page.goto("/projects/APOLLO/issues?tql=" + encodeURIComponent('summary ~ "Landing"'));
    await page.getByRole("button", { name: "Table" }).click();
    await page.getByRole("checkbox", { name: /^Select APOLLO-/ }).click();
    await toolbar.getByRole("button", { name: "More" }).click();
    await expectNoSeriousViolations(page, "Selected issues, more menu");
    await page.getByRole("menuitem", { name: "Move to project…" }).click();
    const move = page.getByRole("dialog", { name: /^Move 1 issue/ });
    await move.getByRole("combobox", { name: "Project" }).click();
    await page.getByRole("option", { name: /Orion/ }).click();
    await expect(move.getByRole("checkbox", { name: /beneath it/ })).toBeChecked();
    await expectNoSeriousViolations(page, "Move issues dialog", "[role=dialog]");
    await move.getByRole("button", { name: "Move 2 issues" }).click();
    await expect(page.getByText("Moved 2 issues")).toBeVisible();

    await page.goto(`/projects/${key}/issues/${key}-1`);
    await page.getByRole("button", { name: "More actions" }).first().click();
    await page.getByRole("menuitem", { name: "Copy issue…" }).click();
    const copy = page.getByRole("dialog", { name: "Copy 1 issue" });
    await copy.getByLabel("Title").fill("Landing again");
    await expect(copy.getByRole("checkbox", { name: /beneath it/ })).not.toBeChecked();
    await expectNoSeriousViolations(page, "Copy issue dialog", "[role=dialog]");
    await copy.getByRole("button", { name: "Copy 1 issue" }).click();
    await page.getByRole("button", { name: "Open", exact: true }).click();
    await page.waitForURL(new RegExp(`${key}-3$`));
    await expect(page.getByText("Landing again").first()).toBeVisible();

    // Moved out, its old address leads to it, even once the project it left is gone.
    await page.getByRole("button", { name: "More actions" }).first().click();
    await page.getByRole("menuitem", { name: "Move to another project…" }).click();
    const back = page.getByRole("dialog", { name: /^Move 1 issue/ });
    await back.getByRole("combobox", { name: "Project" }).click();
    await page.getByRole("option", { name: /Apollo/ }).click();
    await back.getByRole("button", { name: "Move 1 issue" }).click();
    await page.waitForURL(/\/projects\/APOLLO\/issues\/APOLLO-\d+$/);
    const moved = page.url();

    await page.goto(`/projects/${key}/settings`);
    await page.getByRole("button", { name: "Delete…" }).click();
    const remove = page.getByRole("dialog", { name: "Delete Orion?" });
    await expect(remove.getByRole("button", { name: "Delete project" })).toBeDisabled();
    await remove.getByLabel(`Type ${key} to confirm`).fill(key);
    await expectNoSeriousViolations(page, "Delete project dialog", "[role=dialog]");
    await remove.getByRole("button", { name: "Delete project" }).click();
    await expect(page.getByText("Orion deleted")).toBeVisible();
    await page.goto("/projects");
    await expect(page.getByRole("link", { name: /Orion/ })).toHaveCount(0);
    await page.goto(`/projects/${key}/issues/${key}-3`);
    await expect(page).toHaveURL(moved);
    expect((await page.goto(`/projects/${key}/issues/${key}-1`))?.status()).toBe(404);
  });

  test("Claude: a token from the dialog, then the MCP endpoint", async () => {
    await page.goto("/home");
    await page.getByRole("button", { name: /Ada Lovelace/ }).click();
    await page.getByRole("menuitem", { name: /access tokens/i }).click();
    await page.getByRole("dialog").getByRole("button", { name: "New token" }).click();
    const form = page.getByRole("dialog", { name: "New personal access token" });
    await form.getByLabel(/Name/).fill("Claude");
    await form.getByRole("combobox", { name: "Access" }).click();
    await page.getByRole("option", { name: "Read and write" }).click();
    await form.getByRole("button", { name: "Create token" }).click();
    const created = page.getByRole("dialog", { name: "Copy your new token" });
    await expect(created.getByText("claude mcp add")).toBeVisible();
    await expectNoSeriousViolations(page, "New token created", "[role=dialog]");
    const token = await created.getByLabel(/^Token/).inputValue();
    await created.getByRole("button", { name: "I've saved it" }).click();
    await expect(page.getByRole("dialog").getByText(/Read and write/)).toBeVisible();
    await page.keyboard.press("Escape");

    const call = async (name: string, args: object) => {
      const res = await page.request.post("/api/mcp", {
        headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
        data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      });
      expect(res.status()).toBe(200);
      const { result } = await res.json();
      expect(result.isError, result.content[0].text).toBeFalsy();
      return JSON.parse(result.content[0].text);
    };
    const { key } = await call("create_issue", { project: "APOLLO", title: "Filed by Claude" });
    await call("assign_issues", { issues: [key], assignee: "Ada Lovelace" });
    await page.goto(`/projects/APOLLO/issues/${key}`);
    await expect(page.getByText("Filed by Claude").first()).toBeVisible();
    expect((await call("get_issue", { issue: key })).assignee.name).toBe("Ada Lovelace");

    // The browser's own session is no way in.
    const withCookieOnly = await page.request.post("/api/mcp", {
      headers: { accept: "application/json, text/event-stream" },
      data: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect(withCookieOnly.status()).toBe(401);
  });

  test("sign-in", async ({ browser }, testInfo) => {
    const signedOutContext = await browser.newContext({ baseURL: testInfo.project.use.baseURL });
    const signedOut = await signedOutContext.newPage();
    await signedOut.goto("/login");
    await expect(signedOut.getByLabel("Password")).toBeVisible();
    await expectNoSeriousViolations(signedOut, "Sign-in");

    // A public project, as someone who isn't signed in: the same shell, with Sign in in place of Home and Inbox.
    await page.goto("/projects/APOLLO/settings?section=visibility");
    await page.getByRole("checkbox", { name: /Anyone with the link/ }).check();
    const bar = page.getByRole("region", { name: "Unsaved changes" });
    await bar.getByRole("button", { name: "Save changes" }).click();
    await expect(bar).toBeHidden();

    await signedOut.goto("/projects/APOLLO/board");
    const rail = signedOut.getByRole("navigation", { name: "Main" }).first();
    await expect(signedOut.getByRole("link", { name: "Sign in" }).first()).toBeVisible();
    await expect(rail.getByRole("link", { name: "Home" })).toHaveCount(0);
    await expectNoSeriousViolations(signedOut, "Public board, signed out");
    await signedOut.setViewportSize({ width: 390, height: 844 });
    const tabs = signedOut.getByRole("navigation", { name: "Main" }).last();
    await expect(tabs.getByRole("link", { name: "Sign in" })).toBeVisible();
    await expect(tabs.getByRole("link", { name: "Board" })).toHaveAttribute("aria-current", "page");
    await signedOutContext.close();
  });
});
