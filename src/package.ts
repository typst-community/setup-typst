#!/usr/bin/env node
import fs from "fs";
import path from "path";
import * as os from "os";

import * as cache from "@actions/cache";
import * as core from "@actions/core";
import * as exec from "@actions/exec";
import * as tc from "@actions/tool-cache";
import * as toml from "smol-toml";

import { hashJsonObject, hashFile } from "./utils/hash";
import { move, type ManifestPaths } from "./utils/move";
import { isPackageVersion, parsePackageVersion } from "./utils/package-version";

const TYPST_PACKAGES_DIR = {
  linux: () =>
    path.join(
      process.env.XDG_CACHE_HOME ||
        (os.homedir() ? path.join(os.homedir(), ".cache") : undefined)!,
      "typst/packages",
    ),
  darwin: () =>
    path.join(process.env.HOME!, "Library/Caches", "typst/packages"),
  win32: () => path.join(process.env.LOCALAPPDATA!, "typst/packages"),
}[process.platform as string]!();

const packagesLocalDir = path.join(TYPST_PACKAGES_DIR, "/local");
const packagesPreviewDir = path.join(TYPST_PACKAGES_DIR, "/preview");
const cacheKeyPrefix = `typst-${process.platform}-${process.arch}`;

/**
 * Extracts the version of a package from its TOML file.
 * @param toml Path to the TOML file
 * @returns The version of the package
 */
function getPackageVersion(toml: string): string {
  core.debug(`Reading package version from TOML file: '${toml}'.`);
  let content;
  try {
    content = fs.readFileSync(toml, "utf-8");
    core.info(`Successfully read TOML file: '${toml}'.`);
  } catch (error) {
    core.warning(
      `Failed to read TOML file '${toml}': ${
        (error as Error).message
      }. Defaulting to version '0.0.0'.`,
    );
    return "0.0.0";
  }
  try {
    const version = parsePackageVersion(content);
    if (version !== undefined) return version;
  } catch (error) {
    core.warning(
      `Failed to parse TOML file '${toml}': ${(error as Error).message}. Defaulting to version '0.0.0'.`,
    );
    return "0.0.0";
  }
  core.warning(
    `Failed to find version in local package TOML file ${toml}. Package version will be 0.0.0.`,
  );
  return "0.0.0";
}

/**
 * Accept only manifest links whose entire resolution stays inside the package.
 * Relative links must remain valid when the extracted package is moved.
 */
function validateManifestSymlink(
  directory: string,
  tomlPath: string,
): ManifestPaths {
  try {
    const root = fs.realpathSync.native(directory);
    let current = root;
    const pending = [path.basename(tomlPath)];
    const paths = new Map<string, "directory" | "file" | "symlink">();
    let links = 0;

    function checkInside(target: string) {
      const relative = path.relative(root, target);
      if (
        relative === ".." ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
      ) {
        throw new Error("link leaves the package directory");
      }
    }

    // Resolve each path component before processing '..'. A directory
    // symlink may point to a different depth than its apparent location.
    while (pending.length > 0) {
      const component = pending.shift()!;
      if (!component || component === ".") continue;
      if (component === "..") {
        current = path.dirname(current);
        checkInside(current);
        continue;
      }
      const next = path.join(current, component);
      checkInside(next);
      const stats = fs.lstatSync(next);
      if (stats.isSymbolicLink()) {
        paths.set(path.relative(root, next), "symlink");
        const target = fs.readlinkSync(next);
        if (path.posix.isAbsolute(target) || path.win32.parse(target).root) {
          throw new Error("manifest link must be relative");
        }
        if (++links > 40) {
          throw new Error("too many symbolic links");
        }
        pending.unshift(
          ...target.split(process.platform === "win32" ? /[\\/]/ : "/"),
        );
      } else {
        if (pending.length > 0 && !stats.isDirectory()) {
          throw new Error("link traverses a non-directory");
        }
        paths.set(
          path.relative(root, next),
          stats.isDirectory() ? "directory" : "file",
        );
        current = next;
      }
    }
    const target = fs.realpathSync.native(tomlPath);
    checkInside(target);
    if (
      !fs.lstatSync(current).isFile() ||
      path.relative(fs.realpathSync.native(current), target) !== ""
    ) {
      throw new Error("link must resolve to a regular file");
    }
    return paths;
  } catch (error) {
    throw new Error(
      `Unsafe typst.toml symbolic link: ${(error as Error).message}`,
    );
  }
}

/** Creates a minimal manifest for an archive that does not supply one. */
function createPackageManifest(
  directory: string,
  name: string,
  versionOverride?: string,
): string {
  const version = versionOverride ?? "0.0.0";
  // Typst resolves package versions using their canonical directory spelling.
  if (
    !isPackageVersion(version) ||
    version.split(".").map(Number).join(".") !== version
  ) {
    throw new Error(`Invalid package version '${version}' for ${name}.`);
  }

  const entrypoint = [`${name}.typ`, "lib.typ"].find((file) =>
    fs
      .lstatSync(path.join(directory, file), { throwIfNoEntry: false })
      ?.isFile(),
  );
  if (!entrypoint) {
    throw new Error(
      `Cannot create typst.toml for ${name}: expected '${name}.typ' or 'lib.typ' in the ZIP root. Provide a package manifest with the correct entrypoint.`,
    );
  }

  const manifest = { package: { name, version, entrypoint } };
  fs.writeFileSync(
    path.join(directory, "typst.toml"),
    toml.stringify(manifest),
    {
      encoding: "utf-8",
      flag: "wx",
    },
  );
  core.info(`Created typst.toml for ${name} at version ${version}.`);
  return version;
}

/**
 * Downloads and caches the specified Typst preview package.
 * @param cachePackage Path to the Typst package to cache
 * @param executableName Name of the Typst executable
 * @param compileArgs Additional arguments for Typst compilation
 */
export async function cachePackages(
  cachePackage: string,
  executableName: string,
  compileArgs = "",
) {
  if (!fs.existsSync(cachePackage)) {
    core.warning(
      `Dependency path '${cachePackage}' not found. Skipping caching.`,
    );
    return;
  }
  const cacheDir = TYPST_PACKAGES_DIR + "/preview";
  const hash = await hashFile(cachePackage);
  const primaryKey = `${cacheKeyPrefix}-preview-packages-${hash}`;
  core.info(`Computed cache key: ${primaryKey}.`);
  const cacheKey = await cache.restoreCache([cacheDir], primaryKey);
  if (cacheKey != undefined) {
    core.info(`✅ Packages restored from cache.`);
  } else {
    core.debug(`Cache miss. Compiling Typst packages.`);
    await exec.exec(executableName, [
      "compile",
      cachePackage,
      ...compileArgs.split(/\s+/).filter(Boolean),
    ]);
    try {
      let cacheId = await cache.saveCache([cacheDir], primaryKey);
      core.info(`✅ Cache saved successfully with key: ${primaryKey}.`);
      core.debug(`Cache ID: ${cacheId}`);
    } catch (error) {
      core.warning(`Failed to save cache: ${(error as Error).message}.`);
    }
    return;
  }
}

/**
 * Downloads a Typst package from a ZIP archive file and extracts it to the specified directory.
 * @param packagesDir The directory to extract the package to
 * @param name The name of the package
 * @param url The URL of the ZIP archive file
 * @param versionOverride Optional version override for the package
 */
async function downloadZipPackage(
  packagesDir: string,
  name: string,
  url: string,
  versionOverride?: string,
) {
  // Package names become directory names and, for generated manifests, file names.
  if (
    name.match(/^[_\p{XID_Start}][\p{XID_Continue}-]*/u)?.[0] !== name ||
    (process.platform === "win32" &&
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name))
  ) {
    throw new Error(`Invalid package name '${name}'.`);
  }
  if (versionOverride !== undefined && !isPackageVersion(versionOverride)) {
    throw new Error(
      `Invalid package version '${versionOverride}' for ${name}.`,
    );
  }
  const packageDir = path.join(packagesDir, name);
  if (!fs.existsSync(packageDir)) {
    fs.mkdirSync(packageDir);
    core.debug(`Created directory '${packageDir}' for package ${name}.`);
  }
  core.info(`Downloading package ${name} from ${url}.`);
  let packageResponse = await tc.downloadTool(url);
  if (process.platform == "win32") {
    if (!packageResponse.endsWith(".zip")) {
      move(
        packageResponse,
        path.join(
          path.dirname(packageResponse),
          `${path.basename(packageResponse)}.zip`,
        ),
      );
      packageResponse = path.join(
        path.dirname(packageResponse),
        `${path.basename(packageResponse)}.zip`,
      );
    }
  }
  packageResponse = await tc.extractZip(packageResponse);
  core.debug(`Extracted package ${name}.`);
  const dirContent = await new Promise<string[]>((resolve, reject) => {
    fs.readdir(packageResponse, (err, files) => {
      if (err) reject(err);
      else resolve(files);
    });
  });
  if (dirContent.length === 1) {
    const entry = path.join(packageResponse, dirContent[0]);
    const stats = fs.lstatSync(entry);
    if (stats.isDirectory()) {
      packageResponse = entry;
    } else if (!stats.isFile() || dirContent[0] === "typst.toml") {
      throw new Error(
        `Invalid ZIP archive structure for package ${name}: expected a package directory or source file.`,
      );
    }
    // A regular file at the ZIP root is handled by the same manifest logic
    // as an archive containing multiple root entries.
  }
  const tomlPath = path.join(packageResponse, "typst.toml");
  const manifest = fs.lstatSync(tomlPath, { throwIfNoEntry: false });
  const manifestPaths = manifest?.isSymbolicLink()
    ? validateManifestSymlink(packageResponse, tomlPath)
    : undefined;
  let packageVersion = manifest
    ? getPackageVersion(tomlPath)
    : createPackageManifest(packageResponse, name, versionOverride);
  if (versionOverride) {
    if (versionOverride != packageVersion) {
      const tomlContent = fs.readFileSync(tomlPath, "utf-8");
      const parsedToml = toml.parse(tomlContent) as {
        package: { version?: string };
      };
      parsedToml.package.version = versionOverride;
      fs.writeFileSync(tomlPath, toml.stringify(parsedToml), "utf-8");
      core.info(
        `Overridden package version from ${packageVersion} to ${versionOverride}.`,
      );
      packageVersion = versionOverride;
    }
  }
  move(packageResponse, path.join(packageDir, packageVersion), manifestPaths);
  core.info(`✅ Downloaded ${name} to '${packageDir}'`);
}

/**
 * Downloads and caches the specified local Typst packages.
 * @param zipPackages Object containing local package information
 * @param cacheLocalPackages Whether to cache the local packages
 */
export async function downloadZipLocalPackages(
  zipPackages: Record<string, any>,
  cacheLocalPackages: boolean,
) {
  if (!zipPackages.hasOwnProperty("local")) {
    core.debug("No ZIP @local packages, skipping download.");
    return;
  }
  const hash = await hashJsonObject(zipPackages);
  // Do not restore older cached ZIP installations without generated manifests.
  const localCacheKey = cacheLocalPackages
    ? `${cacheKeyPrefix}-local-packages-v2-${hash}`
    : undefined;
  if (localCacheKey) {
    core.info(`Computed cache key: ${localCacheKey}.`);
    const cacheKey = await cache.restoreCache(
      [packagesLocalDir],
      localCacheKey,
    );
    if (cacheKey != undefined) {
      core.info(`✅ Local packages restored from cache.`);
      return;
    }
    core.debug(`Cache miss. Downloading local packages.`);
  }
  core.info(`Downloading ZIP @local packages.`);
  if (!fs.existsSync(packagesLocalDir)) {
    fs.mkdirSync(packagesLocalDir, { recursive: true });
    core.debug(`Created ZIP @local packages directory: '${packagesLocalDir}'.`);
  }
  await Promise.all(
    Object.entries(zipPackages.local).flatMap(([key, value]) => {
      if (typeof value === "string") {
        return downloadZipPackage(packagesLocalDir, key, value);
      } else if (value != null && typeof value === "object") {
        return Object.entries(value).map(([versionOverride, url]) =>
          downloadZipPackage(packagesLocalDir, key, url, versionOverride),
        );
      } else {
        core.warning(`Invalid package URL for ${key}: Expected a string.`);
        return Promise.resolve();
      }
    }),
  );
  if (localCacheKey) {
    try {
      const cacheId = await cache.saveCache([packagesLocalDir], localCacheKey);
      core.info(`✅ Cache saved successfully with key: ${localCacheKey}.`);
      core.debug(`Cache ID: ${cacheId}`);
    } catch (error) {
      core.warning(`Failed to save cache: ${(error as Error).message}.`);
    }
  }
  return;
}

/**
 * Downloads and caches preview Typst packages.
 * @param zipPackages Object containing preview package information
 */
export async function downloadZipPreviewPackages(
  zipPackages: Record<string, any>,
) {
  if (!zipPackages.hasOwnProperty("preview")) {
    core.debug("No ZIP @preview packages, skipping download.");
    return;
  }
  core.info(`Downloading ZIP @preview packages.`);
  if (!fs.existsSync(packagesPreviewDir)) {
    fs.mkdirSync(packagesPreviewDir, { recursive: true });
    core.debug(
      `Created ZIP @preview packages directory: '${packagesPreviewDir}'.`,
    );
  }
  await Promise.all(
    Object.entries(zipPackages.preview).flatMap(([key, value]) => {
      if (typeof value === "string") {
        return downloadZipPackage(packagesPreviewDir, key, value);
      } else if (value != null && typeof value === "object") {
        return Object.entries(value).map(([versionOverride, url]) =>
          downloadZipPackage(packagesPreviewDir, key, url, versionOverride),
        );
      } else {
        core.warning(`Invalid package URL for ${key}: Expected a string.`);
        return Promise.resolve();
      }
    }),
  );
  return;
}
