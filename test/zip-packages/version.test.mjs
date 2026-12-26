import assert from "node:assert/strict";
import test from "node:test";
import { parsePackageVersion } from "../../src/utils/package-version.ts";

for (const [label, input, expected] of [
  ["double quotes", '[package]\nversion = "1.2.3"', "1.2.3"],
  ["single quotes", "[package]\nversion = '1.2.3'", "1.2.3"],
  [
    "comment after table header",
    '[package] # meta\nversion = "1.2.3"',
    "1.2.3",
  ],
  ["quoted table and key", '["package"]\n"version" = "1.2.3"', "1.2.3"],
  ["dotted key", 'package.version = "1.2.3"', "1.2.3"],
  ["inline table", 'package = { version = "1.2.3" }', "1.2.3"],
  [
    "CRLF and version comment",
    '[package]\r\nversion = "1.2.3" # release\r\n',
    "1.2.3",
  ],
  [
    "unrelated version",
    '[tool]\nversion = "9.9.9"\n[package]\nversion = "1.2.3"',
    "1.2.3",
  ],
  ["real zero", "package.version = '0.0.0'", "0.0.0"],
  ["preserve spelling", 'package.version = "01.2.003"', "01.2.003"],
  ["u32 limit", 'package.version = "4294967295.0.1"', "4294967295.0.1"],
  [
    "unrelated large TOML integer",
    'limit = 9007199254740993\npackage.version = "1.2.3"',
    "1.2.3",
  ],
  ["missing table", "[tool]\nversion = '1.2.3'", undefined],
  ["missing field", "[package]", undefined],
  ["not a package table", "package = 'demo'", undefined],
  ["array of tables", "[[package]]\nversion = '1.2.3'", undefined],
  ["non-string version", "package.version = 123", undefined],
  ["incomplete triple", "package.version = '1.2'", undefined],
  ["prerelease", "package.version = '1.2.3-rc.1'", undefined],
  ["build metadata", "package.version = '1.2.3+build'", undefined],
  ["overflow", "package.version = '4294967296.2.3'", undefined],
]) {
  test(label, () => assert.equal(parsePackageVersion(input), expected));
}

test("malformed TOML is rejected by the TOML parser", () => {
  assert.throws(() => parsePackageVersion('[package\nversion = "1.2.3"'));
});
