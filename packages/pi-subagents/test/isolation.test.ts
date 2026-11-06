import { expect, it } from "vitest";
import { ISOLATION_VALUES, normaliseIsolation } from "../src/isolation.js";

it("accepts the old spelling and the new one", () => {
  expect(normaliseIsolation("worktree")).toBe("workspace");
  expect(normaliseIsolation("workspace")).toBe("workspace");
});

it("keeps every off spelling the frontmatter parser accepted", () => {
  for (const v of ["off", "none", "no", false]) expect(normaliseIsolation(v)).toBe("off");
});

it("rejects anything else", () => {
  for (const v of [undefined, null, "", "remote", true, 0]) expect(normaliseIsolation(v)).toBeUndefined();
});

it("lists exactly the documented values", () => {
  expect(ISOLATION_VALUES).toEqual(["workspace", "off"]);
});
