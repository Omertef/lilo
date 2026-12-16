import { describe, expect, it } from "vitest";
import { extensionOf, withExtension } from "./fileName";

describe("export file names", () => {
  it("reads the extension", () => {
    expect(extensionOf("medusa.pes")).toBe("pes");
    expect(extensionOf("C:\\Designs\\Medusa.PES")).toBe("pes");
    expect(extensionOf("medusa")).toBe("");
    expect(extensionOf(".hidden")).toBe("");
  });
  it("adds the extension when the name was retyped without it", () => {
    expect(withExtension("C:\\Designs\\medusa", "pes")).toBe(
      "C:\\Designs\\medusa.pes",
    );
    expect(withExtension("C:\\Designs\\medusa.pes", "pes")).toBe(
      "C:\\Designs\\medusa.pes",
    );
    expect(withExtension("C:\\Designs\\medusa.PES", "pes")).toBe(
      "C:\\Designs\\medusa.PES",
    );
    expect(withExtension("/home/o/my.design", "dst")).toBe(
      "/home/o/my.design.dst",
    );
    expect(withExtension("C:\\x\\notes", "")).toBe("C:\\x\\notes");
  });
});
