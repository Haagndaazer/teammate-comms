import { describe, expect, it } from "vitest";
import { lastPart, normalLocation, tidyName } from "../src/location";

describe("project locations", () => {
  it("reduces every way of writing one repository to the same text, without sign-in details", () => {
    for (const written of [
      "https://github.com/Team/Site.git", "https://user:token@GitHub.com/Team/Site/", "git@github.com:Team/Site.git",
      "ssh://git@github.com/Team/Site", "https://user:p@ss@github.com/Team/Site", "git://github.com/Team/Site.git?x=1#y",
    ]) expect(normalLocation(written)).toBe("github.com/Team/Site");
    expect(normalLocation("svn+ssh://me@svn.example.com:3690/repo")).toBe("svn.example.com:3690/repo");
  });

  it("keeps a folder path, with one kind of slash", () => {
    expect(normalLocation("C:\\work\\notes\\")).toBe("C:/work/notes");
    expect(normalLocation("/home/me/notes/")).toBe("/home/me/notes");
    expect(normalLocation("file:///home/me/notes")).toBe("/home/me/notes");
  });

  it("gives nothing for nothing, or for text too long to be one", () => {
    expect(normalLocation("   ")).toBeNull();
    expect(normalLocation("/")).toBeNull();
    expect(normalLocation(`https://host/${"a".repeat(400)}`)).toBeNull();
  });

  it("makes a display name from the last part", () => {
    expect(tidyName(lastPart("github.com/Team/Site"), 64)).toBe("Site");
    expect(tidyName("  __we!rd/name  ", 64)).toBe("we rd name");
    expect(tidyName("///", 64)).toBeNull();
  });
});
