import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Every path matching the pathspecs that a commit could carry: tracked, or
 * untracked and not ignored, in any directory. A nested repository (such
 * as a second checkout in CI) is listed as its folder, with a trailing
 * "/". A tracked file deleted from the working tree is listed too.
 */
export function pathsGitWouldCommit(
  root: string,
  pathspecs: string[],
): string[] {
  const listed = Bun.spawnSync(
    [
      "git",
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      ...pathspecs,
    ],
    { cwd: root },
  );

  if (!listed.success) {
    throw new Error(
      `Unable to list ${pathspecs.join(", ")} with git in ${root}: ${listed.stderr.toString().trim()}`,
    );
  }

  return [...new Set(listed.stdout.toString().split("\0"))]
    .filter((path) => path !== "")
    .toSorted();
}

/**
 * Each of those paths that opens as a file or folder, so a deleted file
 * and a link to nothing drop out.
 */
export function filesGitWouldCommit(
  root: string,
  pathspecs: string[],
): string[] {
  return pathsGitWouldCommit(root, pathspecs).filter((path) =>
    existsSync(join(root, path)),
  );
}
