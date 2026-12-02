import { describe, expect, test } from "vitest";
import { avatarUrl, initials } from "../types.ts";

describe("generated avatars", () => {
  test("uses initials, not the first two letters of a name", () => {
    expect(initials("mike")).toBe("M");
    expect(initials("Mike Doe")).toBe("MD");
    expect(initials("Guest 1234")).toBe("G1");
    expect(initials("  ")).toBe("?");
    expect(avatarUrl("mike")).toContain("name=M&length=1");
    expect(avatarUrl("Mike Doe")).toContain("name=MD&length=2");
  });
});
