import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// package.json is the source of the version; these copies must follow it on
// every release, or users are pointed at an old version
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(ROOT, file), "utf8");
const { version } = JSON.parse(read("package.json"));

describe("version references", () => {
  test("package-lock.json has the package.json version", () => {
    const lock = JSON.parse(read("package-lock.json"));
    expect(lock.version).toBe(version);
    expect(lock.packages[""].version).toBe(version);
  });

  test("the README pins the current version", () => {
    const pins = [...read("README.md").matchAll(/influxdb-mcp-server@(\d+\.\d+\.\d+)/g)].map((match) => match[1]);
    expect(pins).toEqual([version]);
  });

  test("SECURITY.md supports the current release line", () => {
    const [major, minor] = version.split(".");
    expect(read("SECURITY.md")).toMatch(new RegExp(`^\\| ${major}\\.${minor}\\.x +\\| Yes +\\|$`, "m"));
  });
});
