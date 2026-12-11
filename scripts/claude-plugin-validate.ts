#!/usr/bin/env bun

// Runs `claude plugin validate --json` and fails on every error and warning
// it reports, except a plugin.json without a version: fleet plugins leave
// it out on purpose (see fleet/README.md). --strict would fail on that
// warning too, so this reads the report instead of the exit code.
//
// Usage: bun scripts/claude-plugin-validate.ts <claude> [repository]
// <claude> is the path to the Claude Code binary. The repository defaults
// to the working directory.
import { realpathSync } from "node:fs";
import { relative, resolve } from "node:path";

import { annotation, isInside, type PluginProblem } from "./validate-plugin";

interface Finding {
  /** The field the finding is about, such as "version" or "hooks". */
  path: string;
  message: string;
}

interface ValidatedFile {
  file: string;
  type: string;
  errors: Finding[];
  warnings: Finding[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isList(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function isFinding(value: unknown): value is Finding {
  return (
    isRecord(value) &&
    typeof value["path"] === "string" &&
    typeof value["message"] === "string"
  );
}

function isValidatedFile(value: unknown): value is ValidatedFile {
  return (
    isRecord(value) &&
    typeof value["file"] === "string" &&
    typeof value["type"] === "string" &&
    Array.isArray(value["errors"]) &&
    value["errors"].every(isFinding) &&
    Array.isArray(value["warnings"]) &&
    value["warnings"].every(isFinding)
  );
}

/** The field a marketplace names for a local plugin's version. */
const LOCAL_PLUGIN_VERSION = /^plugins\[\d+\] plugin\.json → version$/;

/**
 * The warning Claude Code gives a plugin.json without a version, checked on
 * its own or through a marketplace that lists it.
 */
export function isMissingVersion(
  { type }: ValidatedFile,
  { path, message }: Finding,
): boolean {
  const isVersionField =
    type === "plugin"
      ? path === "version"
      : type === "marketplace" && LOCAL_PLUGIN_VERSION.test(path);

  return isVersionField && message.startsWith("No version specified.");
}

/**
 * The errors and warnings of a `claude plugin validate --json` report that
 * the fleet does not accept, each attached to its file. Throws when the
 * report does not have the shape this reads.
 */
export function reportProblems(report: unknown, root: string): PluginProblem[] {
  if (!isRecord(report) || !isList(report["contents"])) {
    throw new Error(
      "The report has no contents list. Check that this Claude Code version prints the --json report this script reads.",
    );
  }

  // Claude Code reports a manifest of null for a directory without one.
  const manifest = report["manifest"];
  const files = [
    ...(manifest === null ? [] : [manifest]),
    ...report["contents"],
  ];
  // The report names each file by its real path, symbolic links resolved.
  const resolvedRoot = realpathSync(root);

  return files.flatMap((file) => {
    if (!isValidatedFile(file)) {
      throw new Error(
        `The report lists a file without a file path, a type, and lists of errors and warnings: ${JSON.stringify(file)}.`,
      );
    }

    const path = isInside(resolvedRoot, file.file)
      ? relative(resolvedRoot, file.file)
      : file.file;
    const at = (severity: string, { path: field, message }: Finding) => ({
      path,
      message:
        field === ""
          ? `${severity}: ${message}`
          : `${severity} in ${field}: ${message}`,
    });

    return file.errors
      .map((error) => at("error", error))
      .concat(
        file.warnings
          .filter((warning) => !isMissingVersion(file, warning))
          .map((warning) => at("warning", warning)),
      );
  });
}

export function main(claude: string | undefined, root = process.cwd()): number {
  if (claude === undefined) {
    console.error(
      "::error::Pass the path to the Claude Code binary: bun scripts/claude-plugin-validate.ts <claude> [repository]",
    );
    return 1;
  }

  // The command runs in the repository, so a binary path the caller gave
  // resolves from the caller's directory first. A bare name stays a PATH lookup.
  const binary = claude.includes("/") ? resolve(claude) : claude;
  const validated = Bun.spawnSync(
    [binary, "plugin", "validate", "--json", "."],
    { cwd: root },
  );
  const output = validated.stdout.toString();
  let problems: PluginProblem[];

  try {
    problems = reportProblems(JSON.parse(output), root);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);

    console.error(
      `::error::Unable to read the report of claude plugin validate --json (exit code ${validated.exitCode}): ${reason}`,
    );
    console.error(output.trim(), validated.stderr.toString().trim());
    return 1;
  }

  for (const problem of problems) {
    console.error(annotation(problem));
  }

  if (problems.length > 0) {
    console.error(
      "The fleet fails on every error and warning of claude plugin validate, except a plugin.json without a version.",
    );
    return 1;
  }

  if (!validated.success) {
    console.error(
      `::error::claude plugin validate exited with code ${validated.exitCode} and reported no error: ${validated.stderr.toString().trim()}`,
    );
    return 1;
  }

  console.log(
    "claude plugin validate reports no error and no warning beyond a plugin.json without a version",
  );

  return 0;
}

if (import.meta.main) {
  process.exit(main(process.argv[2], process.argv[3]));
}
