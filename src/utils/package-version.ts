import * as toml from "smol-toml";

/** Typst package versions are three decimal u32s, not compiler SemVer ranges. */
export function isPackageVersion(version: unknown): version is string {
  if (typeof version !== "string") return false;
  const parts = version.split(".");
  return (
    parts.length === 3 &&
    parts.every(
      (part) =>
        part.length > 0 && !/\D/.test(part) && Number(part) <= 0xffffffff,
    )
  );
}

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

  // Keep the original directory spelling and override comparison semantics.
  return isPackageVersion(pkg.version) ? pkg.version : undefined;
}
