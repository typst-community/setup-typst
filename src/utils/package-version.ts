import * as toml from "smol-toml";

/** Extracts the version from a parsed Typst package manifest, if valid. */
export function parsePackageVersion(content: string): string | undefined {
  // Other manifest fields may contain valid 64-bit TOML integers.
  const pkg = toml.parse(content, { integersAsBigInt: true }).package;
  if (
    !pkg ||
    typeof pkg !== "object" ||
    Array.isArray(pkg) ||
    !("version" in pkg)
  ) {
    return undefined;
  }

  // PackageVersion is a triple of u32s, not a compiler SemVer range.
  const version = pkg.version;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
    return undefined;
  }
  if (version.split(".").some((part) => Number(part) > 0xffffffff)) {
    return undefined;
  }

  // Keep the original directory spelling and override comparison semantics.
  return version;
}
