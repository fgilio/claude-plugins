#!/usr/bin/env bun

// Fails on the plugin mistakes `claude plugin validate` lets through: a
// SKILL.md whose frontmatter does not parse (the skill is skipped without
// an error), a name that differs from its directory, a multi-line or
// missing description, a flag that is not a boolean, a hooks.json of the
// wrong shape, a plugin.json that sets a version or a component folder,
// and a relative Markdown link, ${CLAUDE_PLUGIN_ROOT} path or
// ${CLAUDE_SKILL_DIR} path that the installed plugin does not hold.
//
// Usage: bun scripts/validate-plugin.ts [repository]
// The repository defaults to the working directory, so CI can run the
// hub's copy against the repository it checks. The repository root is the
// plugin root, as in every fleet repository.
import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

import { filesGitWouldCommit } from "./git-files";
import { lineAt } from "./markdown-source";

export interface PluginProblem {
  path: string;
  /** The line the problem sits on, when it has one. */
  line?: number;
  message: string;
}

export interface LinkTarget {
  target: string;
  /** Undefined when the destination is written differently in the source. */
  line: number | undefined;
}

/** The plugin at a root, with the paths an install of it holds. */
export interface InstalledPlugin {
  root: string;
  /** Relative to the root: "" for the root, then each file and folder. */
  shipped: Set<string>;
}

/** Why the installed plugin lacks a path inside its root. */
type Absence = "missing" | "uncommitted";

/** Why a link does not open in the installed plugin. */
type PathProblem = "outside" | Absence;

export interface BrokenLink extends LinkTarget {
  problem: PathProblem;
}

type PathVariable = "CLAUDE_PLUGIN_ROOT" | "CLAUDE_SKILL_DIR";

export interface VariablePath {
  variable: PathVariable;
  /** The path after the variable, from its leading "/". */
  path: string;
  line: number;
}

const BOOLEAN_KEYS = ["user-invocable", "disable-model-invocation"];

const STRING_KEYS = ["argument-hint", "model"];

const OUTSIDE_PLUGIN =
  "which is outside the plugin. An installed plugin holds only the files under its root";

const LEFT_OUT = "which git leaves out of the plugin";

const COMPONENT_KEYS = ["skills", "agents", "commands"];

const SKILL_FILE = /^skills\/[^/]+\/SKILL\.md$/;

/** Markdown that Claude Code loads as a skill, agent or command. */
const COMPONENT_FILE = /^(?:skills\/[^/]+\/SKILL|(?:agents|commands)\/.+)\.md$/;

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

const PATH_VARIABLE = /\$\{(CLAUDE_PLUGIN_ROOT|CLAUDE_SKILL_DIR)\}/g;

const LEADING_VARIABLE = /^\$\{(CLAUDE_PLUGIN_ROOT|CLAUDE_SKILL_DIR)\}/;

const OPEN_TAG = "\uE001";

const CLOSE_TAG = "\uE002";

/** A path variable that variablePaths tagged with its index in the source. */
const TAGGED_VARIABLE =
  /\uE001(\d+)\uE002\$\{(?:CLAUDE_PLUGIN_ROOT|CLAUDE_SKILL_DIR)\}/g;

const TAG = /\uE001\d+\uE002/g;

/**
 * A path in text, up to the first space, quote, bracket or punctuation mark
 * that a file name in a plugin never holds. A placeholder such as <name>
 * stays part of it.
 */
const PATH_IN_TEXT = /^\/(?:<[^\s<>/]*>|[^\s"'`()\]<>|,;:#!])*/;

/**
 * A part of a path the text leaves open: a placeholder, a glob, or another
 * variable.
 */
const OPEN_PART = /[<*?{[$]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

/**
 * Where a link destination can start: after "](" in an inline link, or
 * after the label of a reference definition.
 */
const DESTINATION_START =
  /\]\(\s*<?|^ {0,3}\[(?:[^\]\\]|\\.)+\]:[ \t]*\n?[ \t]*<?/gm;

const MARKER = "\uE000";

/**
 * Link and image destinations as a Markdown parser reads them, in document
 * order, so code blocks, code spans and unused definitions never count.
 */
function destinations(markdown: string): string[] {
  const found: string[] = [];

  Bun.markdown.render(markdown, {
    link: (children, { href }) => {
      found.push(href);
      return children;
    },
    image: (children, { src }) => {
      found.push(src);
      return children;
    },
  });

  return found;
}

/**
 * Collects link and image destinations, each with the line it sits on: an
 * inline link's own line, or the definition line of a reference link.
 *
 * Bun.markdown reports no positions, so each place in the source that could
 * hold a destination is marked in turn, and the links whose destination
 * picks up the marker are the ones written there. Text that only looks
 * like a link, such as a code example or an escaped bracket, marks none.
 * Each mark costs a parse, so only the targets isLocated accepts get a
 * line.
 */
export function linkTargets(
  markdown: string,
  isLocated: (target: string) => boolean = () => true,
): LinkTarget[] {
  const targets = destinations(markdown);
  const lines: (number | undefined)[] = targets.map(() => undefined);
  const candidates = [...new Set(targets)]
    .filter((target) => target !== "" && isLocated(target))
    .toSorted((a, b) => b.length - a.length);

  for (const match of markdown.matchAll(DESTINATION_START)) {
    const start = match.index + match[0].length;
    const target = candidates.find((candidate) =>
      markdown.startsWith(candidate, start),
    );

    if (target === undefined) {
      continue;
    }

    const end = start + target.length;
    const marked = destinations(
      markdown.slice(0, end) + MARKER + markdown.slice(end),
    );

    marked.forEach((destination, index) => {
      if (destination.includes(MARKER) && lines[index] === undefined) {
        lines[index] = lineAt(markdown, match.index);
      }
    });
  }

  return targets.map((target, index) => ({ target, line: lines[index] }));
}

/**
 * Decodes percent escapes in a link path. A malformed escape such as "50%"
 * keeps the path as written, which then resolves or reads as missing.
 */
function decodeLinkPath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** Whether a path stays in a folder, read from the path alone. */
export function isInside(folder: string, path: string): boolean {
  const fromFolder = relative(folder, path);

  return !(
    fromFolder === ".." ||
    fromFolder.startsWith(`..${sep}`) ||
    isAbsolute(fromFolder)
  );
}

/**
 * The plugin at this root as an install holds it: each file a commit could
 * carry, and each folder above one. A file only this machine has (ignored,
 * or in a nested checkout such as CI's copy of the hub) is not part of it.
 */
export function installedPlugin(root: string): InstalledPlugin {
  const shipped = new Set([""]);

  for (const file of filesGitWouldCommit(root, ["."])) {
    // git lists a nested repository as its folder, and never commits it.
    if (file.endsWith("/")) {
      continue;
    }

    for (let path = file; path !== "."; path = dirname(path)) {
      shipped.add(path);
    }
  }

  return { root, shipped };
}

/** Why the installed plugin lacks a path inside its root, if it does. */
function absence(
  { root, shipped }: InstalledPlugin,
  path: string,
): Absence | undefined {
  if (shipped.has(relative(root, path))) {
    return undefined;
  }

  return existsSync(path) ? "uncommitted" : "missing";
}

/** Whether Claude Code substitutes this variable in this Markdown file. */
function substitutes(path: string, variable: PathVariable): boolean {
  return variable === "CLAUDE_PLUGIN_ROOT"
    ? COMPONENT_FILE.test(path)
    : SKILL_FILE.test(path);
}

function isPathVariable(value: unknown): value is PathVariable {
  return value === "CLAUDE_PLUGIN_ROOT" || value === "CLAUDE_SKILL_DIR";
}

/**
 * Relative link targets in a Markdown file that the installed plugin does
 * not hold. A target starting with "/" resolves from the repository root,
 * as GitHub renders it. A target that starts with a variable Claude Code
 * substitutes in this file is left to variablePathProblems.
 */
export function brokenLinkTargets(
  plugin: InstalledPlugin,
  path: string,
  markdown: string,
): BrokenLink[] {
  const { root } = plugin;
  const problemOf = (target: string): PathProblem | undefined => {
    const variable = LEADING_VARIABLE.exec(target)?.[1];

    if (
      target === "" ||
      /^[a-z][a-z0-9+.-]*:/i.test(target) ||
      target.startsWith("#") ||
      target.startsWith("//") ||
      (isPathVariable(variable) && substitutes(path, variable))
    ) {
      return undefined;
    }

    const file = decodeLinkPath(target.split(/[?#]/)[0] ?? "");
    const resolved = file.startsWith("/")
      ? join(root, file)
      : join(root, dirname(path), file);

    return isInside(root, resolved) ? absence(plugin, resolved) : "outside";
  };

  return linkTargets(
    markdown,
    (target) => problemOf(target) !== undefined,
  ).flatMap((link) => {
    const problem = problemOf(link.target);

    return problem === undefined ? [] : [{ ...link, problem }];
  });
}

function problemAt(
  path: string,
  line: number | undefined,
  message: string,
): PluginProblem {
  return line === undefined ? { path, message } : { path, line, message };
}

const LINK_MESSAGES: Record<PathProblem, string> = {
  outside: `${OUTSIDE_PLUGIN}, so move the file in or link to its URL.`,
  missing: "which does not exist. Fix the path or remove the link.",
  uncommitted: `${LEFT_OUT}. Commit the file, fix the path or remove the link.`,
};

const VARIABLE_MESSAGES: Record<Absence, string> = {
  missing: "which does not exist. Fix the path or remove it.",
  uncommitted: `${LEFT_OUT}. Commit the file, fix the path or remove it.`,
};

export function linkProblems(
  plugin: InstalledPlugin,
  path: string,
  markdown: string,
): PluginProblem[] {
  return brokenLinkTargets(plugin, path, markdown).map(
    ({ target, line, problem }) =>
      problemAt(path, line, `links to ${target}, ${LINK_MESSAGES[problem]}`),
  );
}

/**
 * Cuts a path back to the folders before its first open part, since only
 * they name a file.
 */
function knownPart(path: string): string {
  const open = path.search(OPEN_PART);

  return open === -1 ? path : path.slice(0, path.lastIndexOf("/", open) + 1);
}

/**
 * The path that text names right after a variable, given the character
 * before the variable, or undefined when no "/" follows it. A path in
 * quotes runs to the closing quote, spaces included. After a variable
 * quoted on its own, as in "${CLAUDE_PLUGIN_ROOT}"/scripts/run.sh, it runs
 * on past the quote. Elsewhere a period that ends the sentence is not part
 * of it.
 */
function pathInText(before: string, after: string): string | undefined {
  if (before === '"' || before === "'") {
    if (after.startsWith(before)) {
      return pathInText("", after.slice(1));
    }

    const end = after.indexOf(before);
    const quoted = end === -1 ? "" : after.slice(0, end);

    if (quoted.startsWith("/") && !quoted.includes("\n")) {
      return quoted;
    }
  }

  return PATH_IN_TEXT.exec(after)?.[0].replace(/(?<=[^./])\.+$/, "");
}

/** The path a link destination names right after a variable. */
function pathInDestination(_before: string, after: string): string | undefined {
  return after.startsWith("/")
    ? decodeLinkPath(after.split(/[?#]/)[0] ?? "")
    : undefined;
}

const onItsOwnLines = (children: string) => `\n${children}\n`;

/**
 * The text of a Markdown document as a parser reads it, each block and
 * code span on lines of its own, and the destinations of its links and
 * images.
 */
function parsedText(markdown: string): { text: string; targets: string[] } {
  const targets: string[] = [];
  const titles: string[] = [];

  const text = Bun.markdown.render(markdown, {
    heading: onItsOwnLines,
    paragraph: onItsOwnLines,
    blockquote: onItsOwnLines,
    code: onItsOwnLines,
    codespan: onItsOwnLines,
    html: onItsOwnLines,
    list: onItsOwnLines,
    listItem: onItsOwnLines,
    table: onItsOwnLines,
    tr: onItsOwnLines,
    th: onItsOwnLines,
    td: onItsOwnLines,
    link: (children, { href, title }) => {
      targets.push(href);
      titles.push(title ?? "");
      return children;
    },
    image: (children, { src, title }) => {
      targets.push(src);
      titles.push(title ?? "");
      return children;
    },
  });

  return { text: [text, ...titles].join("\n"), targets };
}

/**
 * Collects each ${CLAUDE_PLUGIN_ROOT} and ${CLAUDE_SKILL_DIR} path, with
 * its line. Claude Code substitutes the variables anywhere in the file,
 * code included, so every one counts.
 *
 * The path is read as a Markdown parser reads the text around it, so
 * emphasis, escapes and code span backticks never join it. Each variable
 * is tagged with its index before the parse, which maps what the parser
 * reports back to the source. Text the parser drops (the frontmatter, an
 * unused link definition) is read as written.
 */
export function variablePaths(markdown: string): VariablePath[] {
  const occurrences = [...markdown.matchAll(PATH_VARIABLE)];

  if (occurrences.length === 0) {
    return [];
  }

  const tagged = occurrences.reduceRight(
    (source, { index }, position) =>
      `${source.slice(0, index)}${OPEN_TAG}${position}${CLOSE_TAG}${source.slice(index)}`,
    markdown,
  );
  const { text, targets } = parsedText(tagged.replace(FRONTMATTER, ""));
  const parsedPaths = new Map<number, string | undefined>();
  const collect = (
    parsed: string,
    pathAfter: (before: string, after: string) => string | undefined,
  ) => {
    for (const match of parsed.matchAll(TAGGED_VARIABLE)) {
      parsedPaths.set(
        Number(match[1]),
        pathAfter(
          parsed.charAt(match.index - 1),
          parsed.slice(match.index + match[0].length).replaceAll(TAG, ""),
        ),
      );
    }
  };

  collect(text, pathInText);

  for (const target of targets) {
    collect(target, pathInDestination);
  }

  return occurrences.flatMap((occurrence, position) => {
    const variable = occurrence[1];
    const path = parsedPaths.has(position)
      ? parsedPaths.get(position)
      : pathInText(
          markdown.charAt(occurrence.index - 1),
          markdown.slice(occurrence.index + occurrence[0].length),
        );

    return path === undefined || !isPathVariable(variable)
      ? []
      : [{ variable, path, line: lineAt(markdown, occurrence.index) }];
  });
}

/**
 * The paths a file system opens on its way to a path, one per part of it.
 * A command opens the path as written, so the folder before a ".." has to
 * exist and stay in the plugin too.
 */
function pathSteps(folder: string, path: string): string[] {
  const parts = path.split("/").filter((part) => part !== "");

  return parts.map((_, index) => join(folder, ...parts.slice(0, index + 1)));
}

/**
 * Checks each variable path in a skill, agent or command file against the
 * installed plugin. ${CLAUDE_SKILL_DIR} counts in a SKILL.md only, and
 * names a file in that skill's folder. Where a placeholder or glob leaves
 * the path open, the folders before it must exist.
 */
export function variablePathProblems(
  plugin: InstalledPlugin,
  path: string,
  markdown: string,
): PluginProblem[] {
  if (!COMPONENT_FILE.test(path)) {
    return [];
  }

  const { root } = plugin;

  return variablePaths(markdown).flatMap(({ variable, path: named, line }) => {
    if (!substitutes(path, variable)) {
      return [];
    }

    const folder =
      variable === "CLAUDE_PLUGIN_ROOT" ? root : join(root, dirname(path));
    const steps = pathSteps(folder, named);
    const problem = (message: string): PluginProblem[] => [
      { path, line, message: `names \${${variable}}${named}, ${message}` },
    ];

    if (!steps.every((step) => isInside(root, step))) {
      return problem(`${OUTSIDE_PLUGIN}, so move the file in.`);
    }

    if (!steps.every((step) => isInside(folder, step))) {
      const fromRoot = relative(root, join(folder, named));

      return problem(
        `which is outside the skill's folder. Name a file elsewhere in the plugin from its root, as \${CLAUDE_PLUGIN_ROOT}${fromRoot === "" ? "" : `/${fromRoot}`}${named.endsWith("/") ? "/" : ""}.`,
      );
    }

    const absent = pathSteps(folder, knownPart(named))
      .map((step) => absence(plugin, step))
      .find((reason) => reason !== undefined);

    return absent === undefined ? [] : problem(VARIABLE_MESSAGES[absent]);
  });
}

/**
 * Fleet plugins leave version out of plugin.json, so Claude Code takes each
 * commit as a new version and every merge to main reaches users. They keep
 * skills, agents and commands in the default folders, the ones these
 * checks read.
 */
export function manifestProblems(text: string): string[] {
  let manifest: unknown;

  try {
    manifest = JSON.parse(text);
  } catch {
    // validate-json.ts reports a file that does not parse.
    return [];
  }

  if (!isRecord(manifest)) {
    return [];
  }

  return [
    ...("version" in manifest
      ? [
          `sets version to ${JSON.stringify(manifest["version"])}. Remove it: fleet plugins leave version out, so each merge to main reaches users.`,
        ]
      : []),
    ...COMPONENT_KEYS.filter((key) => key in manifest).map(
      (key) =>
        `sets ${key}. Remove it and keep ${key} in the default ${key}/ folder, the only one the fleet checks read.`,
    ),
  ];
}

export function frontmatterProblems(path: string, markdown: string): string[] {
  const frontmatter = FRONTMATTER.exec(markdown)?.[1];

  if (frontmatter === undefined) {
    return [
      "has no frontmatter. Start the file with a --- block that sets name and description.",
    ];
  }

  let fields: unknown;

  try {
    fields = Bun.YAML.parse(frontmatter);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);

    return [
      `has frontmatter that is not valid YAML (${reason}). Claude Code skips the skill without an error.`,
    ];
  }

  if (!isRecord(fields)) {
    return ["has frontmatter that is not a YAML mapping of keys to values."];
  }

  const problems: string[] = [];
  const directory = basename(dirname(path));
  const { name, description } = fields;

  if (name !== directory) {
    problems.push(
      `sets name to ${JSON.stringify(name)}. Set it to "${directory}", the name of its directory.`,
    );
  }

  if (typeof description !== "string" || description.trim() === "") {
    problems.push(
      "has no description. Add one line that says what the skill does and when to use it.",
    );
  } else if (description.trim().includes("\n")) {
    problems.push(
      "has a description that spans several lines once parsed. Write it as one paragraph (a folded > block or a single line).",
    );
  }

  for (const key of BOOLEAN_KEYS) {
    if (key in fields && typeof fields[key] !== "boolean") {
      problems.push(
        `sets ${key} to ${JSON.stringify(fields[key])}. Set it to true or false.`,
      );
    }
  }

  for (const key of STRING_KEYS) {
    if (key in fields && typeof fields[key] !== "string") {
      problems.push(
        `sets ${key} to ${JSON.stringify(fields[key])}. Set it to a string.`,
      );
    }
  }

  if (
    "allowed-tools" in fields &&
    typeof fields["allowed-tools"] !== "string" &&
    !isStringArray(fields["allowed-tools"])
  ) {
    problems.push(
      "sets allowed-tools to a value that is neither a string nor a list of strings.",
    );
  }

  return problems;
}

function commandHookProblems(event: string, matcher: unknown): string[] {
  if (!isRecord(matcher)) {
    return [`has a ${event} entry that is not an object.`];
  }

  if ("matcher" in matcher && typeof matcher["matcher"] !== "string") {
    return [`has a ${event} matcher that is not a string.`];
  }

  if (!Array.isArray(matcher["hooks"])) {
    return [`has a ${event} entry without a hooks list.`];
  }

  return matcher["hooks"].flatMap((hook: unknown) => {
    if (!isRecord(hook) || typeof hook["type"] !== "string") {
      return [`has a ${event} hook without a type.`];
    }

    if (hook["type"] === "command" && typeof hook["command"] !== "string") {
      return [`has a ${event} command hook without a command string.`];
    }

    if ("timeout" in hook && typeof hook["timeout"] !== "number") {
      return [`has a ${event} hook whose timeout is not a number of seconds.`];
    }

    return [];
  });
}

/**
 * Checks the shape of hooks/hooks.json: a map of hook events to matchers,
 * or a list of hook modules.
 */
export function hooksProblems(text: string): string[] {
  let hooksFile: unknown;

  try {
    hooksFile = JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);

    return [`does not parse as JSON (${reason}).`];
  }

  if (!isRecord(hooksFile)) {
    return ["is not a JSON object."];
  }

  const { hooks, modules } = hooksFile;

  if (hooks === undefined && modules === undefined) {
    return ['sets neither "hooks" nor "modules".'];
  }

  const problems: string[] = [];

  if (modules !== undefined && !isStringArray(modules)) {
    problems.push('sets "modules" to something other than a list of paths.');
  }

  if (hooks !== undefined) {
    if (!isRecord(hooks)) {
      problems.push('sets "hooks" to something other than an object.');
    } else {
      for (const [event, matchers] of Object.entries(hooks)) {
        if (Array.isArray(matchers)) {
          problems.push(
            ...matchers.flatMap((matcher: unknown) =>
              commandHookProblems(event, matcher),
            ),
          );
        } else {
          problems.push(`sets ${event} to something other than a list.`);
        }
      }
    }
  }

  return problems;
}

export async function validatePlugin(root: string): Promise<{
  checked: number;
  problems: PluginProblem[];
}> {
  const plugin = installedPlugin(root);
  const markdownPaths = filesGitWouldCommit(root, ["*.md"]);
  const hooksPaths = filesGitWouldCommit(root, ["hooks/hooks.json"]);
  const manifestPaths = filesGitWouldCommit(root, [
    ".claude-plugin/plugin.json",
  ]);

  const markdownProblems = await Promise.all(
    markdownPaths.map(async (path) => {
      const markdown = await Bun.file(join(root, path)).text();

      return [
        ...linkProblems(plugin, path, markdown),
        ...variablePathProblems(plugin, path, markdown),
        ...(SKILL_FILE.test(path)
          ? frontmatterProblems(path, markdown)
          : []
        ).map((message) => ({ path, message })),
      ];
    }),
  );

  const jsonProblems = async (
    paths: string[],
    check: (text: string) => string[],
  ): Promise<PluginProblem[]> =>
    (
      await Promise.all(
        paths.map(async (path) =>
          check(await Bun.file(join(root, path)).text()).map((message) => ({
            path,
            message,
          })),
        ),
      )
    ).flat();

  return {
    checked: markdownPaths.length + hooksPaths.length + manifestPaths.length,
    problems: [
      ...markdownProblems.flat(),
      ...(await jsonProblems(hooksPaths, hooksProblems)),
      ...(await jsonProblems(manifestPaths, manifestProblems)),
    ],
  };
}

/**
 * Formats a problem as a GitHub workflow command, so the run attaches it
 * to its file, and to its line when it has one.
 */
export function annotation({ path, line, message }: PluginProblem): string {
  return line === undefined
    ? `::error file=${path}::${path} ${message}`
    : `::error file=${path},line=${line}::${path}:${line} ${message}`;
}

export async function main(root = process.cwd()): Promise<number> {
  const { checked, problems } = await validatePlugin(root);

  for (const problem of problems) {
    console.error(annotation(problem));
  }

  if (problems.length > 0) {
    return 1;
  }

  console.log(`checked ${checked} Markdown, hooks and plugin.json files`);

  return 0;
}

if (import.meta.main) {
  process.exit(await main(process.argv[2]));
}
