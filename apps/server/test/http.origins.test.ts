import { describe, expect, it } from "vitest";
import { allowedOrigins, isAllowedOrigin } from "../src/http/origins";

describe("allowedOrigins", () => {
  it("normalizes PUBLIC_URL to a URL origin", () => {
    expect(allowedOrigins({ PUBLIC_URL: "http://localhost:5173/" })).toEqual(["http://localhost:5173"]);
    expect(allowedOrigins({ PUBLIC_URL: "https://chat.example.com/app?x=1" })).toEqual([
      "https://chat.example.com",
    ]);
  });
});

describe("isAllowedOrigin", () => {
  const config = { PUBLIC_URL: "http://localhost:5173/" };

  it("accepts the same origin", () => {
    expect(isAllowedOrigin(config, "http://localhost:5173")).toBe(true);
  });

  it("rejects a different port, scheme or host", () => {
    expect(isAllowedOrigin(config, "http://localhost:5174")).toBe(false);
    expect(isAllowedOrigin(config, "https://localhost:5173")).toBe(false);
    expect(isAllowedOrigin(config, "http://127.0.0.1:5173")).toBe(false);
  });

  it("rejects a missing origin and an un-normalized one", () => {
    expect(isAllowedOrigin(config, undefined)).toBe(false);
    expect(isAllowedOrigin(config, "http://localhost:5173/")).toBe(false);
  });

  it("never accepts an opaque origin, even when PUBLIC_URL has one", () => {
    expect(allowedOrigins({ PUBLIC_URL: "capacitor://localhost" })).toEqual([]);
    expect(isAllowedOrigin({ PUBLIC_URL: "capacitor://localhost" }, "null")).toBe(false);
  });
});
