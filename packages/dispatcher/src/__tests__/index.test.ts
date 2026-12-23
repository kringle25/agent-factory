import { describe, expect, test } from "bun:test";
import { packageInfo } from "../index";

describe("@agent-factory/dispatcher", () => {
  test("exposes its package identity", () => {
    expect(packageInfo).toEqual({ name: "@agent-factory/dispatcher", buildPhase: "P3" });
  });
});
