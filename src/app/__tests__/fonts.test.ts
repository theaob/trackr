import { execFileSync } from "child_process";
import fs from "fs";
import { describe, expect, it } from "vitest";

describe("fonts", () => {
  const css = fs.readFileSync("src/app/fonts.css", "utf8");
  const used = Array.from(css.matchAll(/url\("\/fonts\/([^"]+)"\)/g), (m) => m[1]).sort();

  it("are all in the repository, with their license", () => {
    const files = fs.readdirSync("public/fonts").filter((f) => f.endsWith(".woff2"));
    expect(used).toEqual(files.sort());
    expect(fs.readFileSync("public/fonts/OFL.txt", "utf8")).toContain("SIL Open Font License");
  });

  it("aren't downloaded during the build, which fails when Google doesn't answer", () => {
    const sources = execFileSync("git", ["ls-files", "src"], { encoding: "utf8" }).split("\n");
    const offenders = sources.filter((f) => /\.tsx?$/.test(f) && fs.existsSync(f) && /from "next\/font\/google"/.test(fs.readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });
});
