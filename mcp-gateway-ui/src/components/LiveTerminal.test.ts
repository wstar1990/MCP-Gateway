import { describe, expect, it } from "vitest";
import { parseSshTarget } from "./LiveTerminal";

describe("parseSshTarget", () => {
  it("extracts alias and host targets", () => {
    expect(parseSshTarget("ssh quant 'systemctl status app'")).toBe("quant");
    expect(parseSshTarget("ssh -p 2222 -i ~/.ssh/id_ed25519 vic@192.168.1.10 uptime")).toBe(
      "vic@192.168.1.10",
    );
    expect(parseSshTarget("ssh.exe nas")).toBe("nas");
  });

  it("returns null for non-ssh commands", () => {
    expect(parseSshTarget("git status")).toBeNull();
    expect(parseSshTarget("echo ssh quant")).toBeNull();
  });
});
