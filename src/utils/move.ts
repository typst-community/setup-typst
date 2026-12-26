#!/usr/bin/env node
import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";

import { setFailed } from "@actions/core";

/** The relative nodes encountered when validating a package manifest link. */
export type ManifestPaths = ReadonlyMap<
  string,
  "directory" | "file" | "symlink"
>;

function copyWithManifestLinks(
  src: string,
  dest: string,
  paths: ManifestPaths,
) {
  const destStat = fs.lstatSync(dest, { throwIfNoEntry: false });
  if (destStat && !destStat.isDirectory()) {
    throw new Error("destination package is not a directory");
  }
  const root = destStat
    ? fs.realpathSync.native(dest)
    : path.join(
        fs.realpathSync.native(path.dirname(dest)),
        path.basename(dest),
      );

  // The validated path list visits each real directory before its children.
  // Do not follow a pre-existing directory link or replace a directory.
  for (const [relative, kind] of paths) {
    const stats = fs.lstatSync(path.join(dest, relative), {
      throwIfNoEntry: false,
    });
    if (
      stats &&
      (kind === "directory"
        ? !stats.isDirectory()
        : !stats.isFile() && !stats.isSymbolicLink())
    ) {
      throw new Error(`incompatible cached manifest path '${relative}'`);
    }
  }

  fs.cpSync(src, dest, {
    recursive: true,
    force: true,
    verbatimSymlinks: true,
    filter(source, target) {
      const kind = paths.get(path.relative(src, source));
      if (kind !== "symlink" && kind !== "file") return true;
      const existing = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!existing || (kind === "file" && !existing.isSymbolicLink())) {
        return true;
      }
      const link = kind === "symlink" ? fs.readlinkSync(source) : undefined;
      if (
        link !== undefined &&
        existing.isSymbolicLink() &&
        fs.readlinkSync(target) === link
      ) {
        return false;
      }
      const parent = fs.realpathSync.native(path.dirname(target));
      const relative = path.relative(root, parent);
      if (
        relative === ".." ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative) ||
        (!existing.isFile() && !existing.isSymbolicLink())
      ) {
        throw new Error("unsafe cached manifest link destination");
      }

      // Do not follow a cached link when copying a verified manifest file.
      // Create its replacement first, then replace just the validated node.
      const temporary = path.join(parent, `.setup-typst-${randomUUID()}`);
      if (link === undefined) {
        fs.copyFileSync(source, temporary, fs.constants.COPYFILE_EXCL);
      } else {
        fs.symlinkSync(
          link,
          temporary,
          fs.statSync(source).isDirectory() ? "dir" : "file",
        );
      }
      try {
        fs.renameSync(temporary, target);
      } finally {
        if (fs.lstatSync(temporary, { throwIfNoEntry: false })) {
          fs.unlinkSync(temporary);
        }
      }
      return false;
    },
  });
}

/**
 * Moves a file or directory from source to destination.
 * If the move fails, it attempts to copy and then delete the source.
 * @param src Source path
 * @param dest Destination path
 * @param manifestPaths Optional verified package-relative manifest links
 */
export function move(src: string, dest: string, manifestPaths?: ManifestPaths) {
  if (src != dest) {
    try {
      fs.renameSync(src, dest);
    } catch (error) {
      try {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        if (manifestPaths) {
          copyWithManifestLinks(src, dest, manifestPaths);
        } else {
          fs.cpSync(src, dest, { recursive: true, force: true });
        }
        fs.rmSync(src, { recursive: true, force: true });
      } catch (error) {
        const message = `Failed to move '${src}' to '${dest}': ${(error as Error).message}.`;
        if (manifestPaths) throw new Error(message);
        setFailed(message);
      }
    }
  }
}
