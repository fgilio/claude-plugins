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
import { existsSync, lstatSync, statSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

import { filesGitWouldCommit, pathsGitWouldCommit } from "./git-files";
import { lineAt } from "./markdown-source";
import { fileAnnotation } from "./workflow-command";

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
  /** Relative to the root, each file a commit could carry. */
  files: Set<string>;
  /** Relative to the root: "" for the root, then each folder above a file. */
  folders: Set<string>;
  /** Relative to the root, each of those files that is a symbolic link. */
  links: Set<string>;
}

/** A stretch of text, and how to read the paths in it. */
interface Passage {
  text: string;
  kind: PathKind;
}

/** Why the installed plugin lacks a path inside its root. */
type Absence = "missing" | "uncommitted";

/** Why a link does not open in the installed plugin. */
type PathProblem = "outside" | Absence;

export interface BrokenLink extends LinkTarget {
  problem: PathProblem;
}

type PathVariable = "CLAUDE_PLUGIN_ROOT" | "CLAUDE_SKILL_DIR";

/** A path a variable names, and the part of it that names known files. */
interface NamedPath {
  /** The path after the variable, from its leading "/". */
  path: string;
  /**
   * The folders before a placeholder, glob or variable leaves the path
   * open, or the whole path when nothing does.
   */
  knownPath: string;
}

export interface VariablePath extends NamedPath {
  variable: PathVariable;
  line: number;
  /** Where the path sits, which sets how it is read and resolved. */
  kind: PathKind;
}

/**
 * Prose and frontmatter values, a code span or block, a shell block, a
 * shell-form hook command, a link or image destination, an exec-form
 * argument, or one that env reads as an assignment.
 */
type PathKind =
  | "text"
  | "code"
  | "shell"
  | "hook"
  | "link"
  | "literal"
  | "assignment";

const BOOLEAN_KEYS = ["user-invocable", "disable-model-invocation"];

const STRING_KEYS = ["argument-hint", "model"];

const OUTSIDE_PLUGIN =
  "which is outside the plugin. An installed plugin holds only the files under its root";

const LEFT_OUT = "which git leaves out of the plugin";

/**
 * Where Claude Code finds each component when no manifest key moves it,
 * the only place these checks read.
 */
const COMPONENT_HOMES: Record<string, string> = {
  skills: "the default skills/ folder",
  agents: "the default agents/ folder",
  commands: "the default commands/ folder",
  hooks: "hooks/hooks.json",
};

// Claude Code joins a component folder's name as written, and matches the
// Markdown file names in it in any case.
const SKILL_FILE = /^skills\/[^/]+\/(?i:SKILL\.md)$/;

/** Markdown that Claude Code loads as a skill, agent or command. */
const COMPONENT_FILE =
  /^(?:skills\/[^/]+\/(?i:SKILL)|(?:agents|commands)\/.+)\.(?i:md)$/;

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

/**
 * A variable Claude Code substitutes, or a bare $CLAUDE_PLUGIN_ROOT, which
 * the shell of a hook command expands from its environment.
 */
const PATH_VARIABLE =
  /\$\{(CLAUDE_PLUGIN_ROOT|CLAUDE_SKILL_DIR)\}|\$(CLAUDE_PLUGIN_ROOT)(?!\w)/g;

/**
 * A variable that starts a path: alone, before its first "/", or before a
 * link's query or fragment.
 */
const LEADING_VARIABLE =
  /^\$\{(CLAUDE_PLUGIN_ROOT|CLAUDE_SKILL_DIR)\}(?:[/?#]|$)/;

/** The variable a link destination starts with as written, a Markdown escape allowed. */
const WRITTEN_LEADING_VARIABLE = /^\\?\$\{(\w+)\}/;

const OPEN_TAG = "\uE001";

const CLOSE_TAG = "\uE002";

/** A path variable that variablePaths tagged with its index in the source. */
const TAGGED_VARIABLE =
  /\uE001(\d+)\uE002(\$(?:\{(?:CLAUDE_PLUGIN_ROOT|CLAUDE_SKILL_DIR)\}|CLAUDE_PLUGIN_ROOT(?!\w)))/g;

const TAG = /\uE001\d+\uE002/g;

/**
 * A path in text, up to the first space, quote, bracket or punctuation mark
 * that a file name in a plugin never holds. A placeholder such as <name>
 * stays part of it.
 */
const PATH_IN_TEXT = /^\/(?:<[^\s<>/]*>|[^\s"'`()\]<>|,;:#!])*/;

/**
 * What marks a part of a word that a reader before the one at hand
 * expands: a $NAME the shell around a -c script expands, or a ${NAME} env -S
 * expands. The path is open there, even where the reader at hand quotes
 * it, as in bash -c "cat '<path>/$NAME'".
 */
const EXPANDED = "\uE005";

/**
 * A part of a path the text leaves open: a placeholder, a glob, or another
 * variable.
 */
const OPEN_PART = /[<*?{[$]/;

/**
 * The spans Claude Code runs as shell commands before the model reads the
 * file: a block opened with ```!, and !`command` at the start of a line
 * or after a space.
 */
const EXECUTED_BLOCK = /```!\s*\n?[\s\S]*?\n?```/g;

const EXECUTED_SPAN = /(?<=^|\s)!`[^`]+`/gm;

/** The languages of a code block that a shell reads as one script. */
const SCRIPT_LANGUAGE = /^(?:bash|sh|shell|zsh|ksh)$/i;

/** The languages of a shell transcript, where output sits between commands. */
const TRANSCRIPT_LANGUAGE = /^(?:console|shellsession)$/i;

/**
 * The prompt before a command in a transcript, as in "$ ", "me@box:~$ " or
 * "me@box:~/repo$ ".
 */
const PROMPT = /^\s*(?:\[[^\]\n]*\]|\S*[@:~\\]\S*)?[$#%>] /;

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

/** A backslash escape or an entity reference, as CommonMark reads them. */
const MARKDOWN_ESCAPE =
  /\\([!-/:-@[-`{-~])|&(?:#\d{1,7}|#x[\da-f]{1,6}|[a-z][a-z\d]{1,31});/gi;

/**
 * A link destination as a Markdown parser decodes it. Bun.markdown reports
 * the destination as written, so its backslash escapes and entity
 * references still stand.
 */
function decodedDestination(destination: string): string {
  return destination.replaceAll(
    MARKDOWN_ESCAPE,
    (escape, punctuation: string | undefined) =>
      punctuation ??
      Bun.markdown.render(escape, { paragraph: (children) => children }),
  );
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
 * The working tree entry at a path, a link itself included, or undefined
 * when none opens: a deleted file, or one under a folder since replaced by
 * a file.
 */
function entryAt(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

/**
 * The plugin at this root as an install holds it: each file a commit could
 * carry, and each folder above one. A file only this machine has (ignored,
 * or in a nested checkout such as CI's copy of the hub) is not part of it.
 */
export function installedPlugin(root: string): InstalledPlugin {
  const files = new Set<string>();
  const folders = new Set([""]);
  const links = new Set<string>();
  const folderLinks = new Map<string, boolean>();
  const isLinkAt = (folder: string) => {
    const isLink =
      folderLinks.get(folder) ??
      entryAt(join(root, folder))?.isSymbolicLink() === true;

    folderLinks.set(folder, isLink);

    return isLink;
  };

  for (const file of pathsGitWouldCommit(root, ["."])) {
    const ancestors: string[] = [];

    for (let folder = dirname(file); folder !== "."; folder = dirname(folder)) {
      ancestors.push(folder);
    }

    // git still lists the files of a folder since replaced by a link, even
    // an ignored one. They open through the link.
    if (ancestors.some((folder) => isLinkAt(folder))) {
      continue;
    }

    // lstat keeps a link to nothing, which symbolicLinkProblems reports.
    const entry = entryAt(join(root, file));

    // git lists a nested repository or submodule as its folder, and a
    // tracked file since replaced by one. None ships as a file.
    if (file.endsWith("/") || entry === undefined || entry.isDirectory()) {
      continue;
    }

    files.add(file);

    if (entry.isSymbolicLink()) {
      links.add(file);
    }

    ancestors.forEach((folder) => folders.add(folder));
  }

  return { root, files, folders, links };
}

/**
 * Why the installed plugin cannot open a path inside its root, if it
 * cannot. The path opens one part at a time, as a command opens it, so
 * each part before the last is a folder that has to exist and ship, the
 * one before a ".." included.
 */
function openingProblem(
  { root, files, folders, links }: InstalledPlugin,
  from: string,
  path: string,
): Absence | undefined {
  const parts = path.split("/").filter((part) => part !== "");

  for (const index of parts.keys()) {
    const step = join(from, ...parts.slice(0, index + 1));
    const fromRoot = relative(root, step);
    const isFolder = index < parts.length - 1 || path.endsWith("/");

    // existsSync fails on a path through a file.
    if (!existsSync(step) || (isFolder && !statSync(step).isDirectory())) {
      return "missing";
    }

    if (!files.has(fromRoot) && !folders.has(fromRoot)) {
      return "uncommitted";
    }

    // symbolicLinkProblems reports the link, so the check ends there.
    if (links.has(fromRoot)) {
      return undefined;
    }
  }

  return undefined;
}

/**
 * Fleet plugins ship plain files: an install copies the plugin into a
 * cache, and the path checks read each path as written.
 */
export function symbolicLinkProblems({
  links,
}: InstalledPlugin): PluginProblem[] {
  return [...links].map((path) => ({
    path,
    message:
      "is a symbolic link. Fleet plugins ship plain files, so replace it with the file or folder it points to.",
  }));
}

/**
 * Whether a link names a folder: it ends in "/", or in a "." or ".." that
 * a URL resolves to one.
 */
function namesFolder(path: string): boolean {
  return /(?:^|\/)\.{0,2}$/.test(path);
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
    const destination = decodedDestination(target);
    const variable = LEADING_VARIABLE.exec(destination)?.[1];

    if (
      destination === "" ||
      /^[a-z][a-z0-9+.-]*:/i.test(destination) ||
      destination.startsWith("#") ||
      destination.startsWith("//") ||
      (isPathVariable(variable) &&
        // Claude Code substitutes the variable as written, never one an
        // entity reference spells.
        WRITTEN_LEADING_VARIABLE.exec(target)?.[1] === variable &&
        substitutes(path, variable))
    ) {
      return undefined;
    }

    const file = decodeLinkPath(destination.split(/[?#]/)[0] ?? "");
    const base = file.startsWith("/") ? root : join(root, dirname(path));
    const resolved = join(base, file);

    if (!staysInside(root, base, file)) {
      return "outside";
    }

    const fromRoot = relative(root, resolved);

    return openingProblem(
      plugin,
      root,
      namesFolder(file) ? `${fromRoot}/` : fromRoot,
    );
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

const VARIABLE_MESSAGES: Record<PathProblem, string> = {
  outside: `${OUTSIDE_PLUGIN}, so move the file in.`,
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

/** Cuts a path back to the folders before an index, unless it is -1. */
function foldersBefore(path: string, index: number): string {
  return index === -1 ? path : path.slice(0, path.lastIndexOf("/", index) + 1);
}

/**
 * The path prose names right after a variable, given the character before
 * the variable, or undefined when no "/" follows it. A path in quotes runs
 * to the closing quote, spaces included. After a variable quoted on its
 * own, as in "${CLAUDE_PLUGIN_ROOT}"/scripts/run.sh, it runs on past the
 * quote. Elsewhere a period that ends the sentence is not part of it.
 */
function prosePath(before: string, after: string): string | undefined {
  if (before === '"' || before === "'") {
    if (after.startsWith(before)) {
      return prosePath("", after.slice(1));
    }

    const end = after.indexOf(before);
    const quoted = end === -1 ? "" : after.slice(0, end);

    if (quoted.startsWith("/") && !quoted.includes("\n")) {
      return quoted;
    }
  }

  return PATH_IN_TEXT.exec(after)?.[0].replace(/(?<=[^./])\.+$/, "");
}

/**
 * The path a string passed as written names after the variable, as an
 * exec-form hook passes it to the process: the rest of the string, open
 * from another variable on. In a list such as the PATH=<root>/bin:/usr/bin
 * env reads, the path is one entry.
 */
function pathInLiteral(after: string, list?: string): NamedPath | undefined {
  if (!after.startsWith("/")) {
    return undefined;
  }

  const entry = list === undefined ? after : (after.split(":")[0] ?? "");
  const path =
    FOLDER_LISTS.has(list ?? "") && !entry.endsWith("/") ? `${entry}/` : entry;

  return {
    path: path.replaceAll(EXPANDED, ""),
    knownPath: foldersBefore(path, path.search(EXEC_FORM_OPEN)),
  };
}

function pathInText(lineBefore: string, after: string): NamedPath | undefined {
  const path = prosePath(lineBefore.slice(-1), after);

  return path === undefined
    ? undefined
    : { path, knownPath: foldersBefore(path, path.search(OPEN_PART)) };
}

/**
 * The path a link destination names after the variable that starts it. A
 * variable elsewhere, such as in a query, names no file.
 */
function pathInDestination(
  lineBefore: string,
  after: string,
): NamedPath | undefined {
  // A backslash can escape the "$", which leaves the variable at the start.
  if (decodedDestination(`${lineBefore}$`) !== "$") {
    return undefined;
  }

  const path = decodeLinkPath(decodedDestination(after).split(/[?#]/)[0] ?? "");

  return path.startsWith("/") ? { path, knownPath: path } : undefined;
}

/** Where shell text leaves off. */
interface ShellContext {
  /** The quote that holds where the text ends, the one around a ${ } included. */
  quote: string;
  /** The quote left open by the text itself, or "". */
  openQuote: string;
  /** Whether the text ends in a comment or a heredoc body, which read as prose. */
  isProse: boolean;
  /**
   * Whether a variable where the text ends expands, as it does outside
   * single quotes, comments and quoted heredoc bodies.
   */
  expands: boolean;
  /** What closes each open substitution, group or ${ }, innermost last. */
  closers: string[];
  /** The quote around each open substitution, group or ${ }, innermost last. */
  quotesOutside: string[];
  /** Where the quote the text leaves open starts, or -1. */
  quoteStart: number;
}

/**
 * An assignment up to the text's end, as in PATH= or
 * export CLASSPATH="lib:. The value so far is one shell word, quoted parts
 * included.
 */
const ASSIGNMENT_WORD =
  /(?<![^\s;&|(])([A-Za-z_]\w*)\+?=(?:[^\s;&|"'\\]|\\.|"(?:[^"\\]|\\.)*"|'[^']*')*(?:"(?:[^"\\]|\\.)*|'[^']*)?$/;

/** A PATH-style name, whose value lists entries that ":" separates. */
const LIST_NAME = /^[A-Za-z_]*PATH$/;

/** What ends a list entry: a ":", or one an expansion such as ${PATH:+:$PATH} adds. */
const LIST_SEPARATOR = /:|\$\{\w+:?[-+]["']?:/;

/** Builtins whose arguments assign, such as export PATH=... */
const ASSIGNING_BUILTIN = /^(?:export|declare|local|readonly|typeset)$/;

/** Prefixes that read a NAME=value argument as an assignment, as env does. */
const ASSIGNING_PREFIX = /^(?:.*\/)?(?:env|sudo)$/;

/** A NAME=value word. */
const ASSIGNMENT = /^[A-Za-z_]\w*=/;

/** A quote that opens a whole assignment word, as in env "PATH=...". */
const QUOTED_ASSIGNMENT = /(?<![^\s;&|(])(["'])([A-Za-z_]\w*\+?=)/g;

/**
 * The name an assignment the text ends in assigns, such as PATH. The
 * assignment counts only before the command word, or after a builtin such
 * as export.
 */
function assignedName(textBefore: string): string | undefined {
  const joined = textBefore.replaceAll("\\\n", "");
  const lineStart = joined.lastIndexOf("\n") + 1;
  const written = joined.slice(lineStart);
  // Quote removal makes "PATH=a" read as PATH="a", for what reads arguments.
  const line = written.replace(QUOTED_ASSIGNMENT, "$2$1");
  const assignment = ASSIGNMENT_WORD.exec(line);

  // Inside a quote, as in NOTE="Set PATH=...", PATH= is text.
  if (
    !assignment ||
    shellContextAt(joined.slice(0, lineStart + assignment.index)).openQuote !==
      ""
  ) {
    return undefined;
  }

  const words = withoutRedirections(
    commandTokens(line.slice(0, assignment.index)),
  ).map(withQuotesRemoved);
  // The shell assigns only a NAME= it reads unquoted.
  const isQuoted =
    written.charAt(assignment.index) !== line.charAt(assignment.index);
  const { start } = commandStart(words);
  const isAssignment =
    ASSIGNING_BUILTIN.test(words[start] ?? "") ||
    (start === words.length &&
      (!isQuoted || words.some((word) => ASSIGNING_PREFIX.test(word))));

  return isAssignment ? assignment[1] : undefined;
}

/** A PATH-style assignment env reads, up to the text's end. */
const LITERAL_PATH_LIST = /^([A-Za-z_]*PATH)=(?:[^:]*:)*$/;

/**
 * A placeholder Claude Code substitutes in an exec-form argument. Any other
 * ${NAME} stays as written, since no shell runs.
 */
const EXEC_FORM_PLACEHOLDER =
  /\$\{(?:CLAUDE_PLUGIN_ROOT|CLAUDE_PROJECT_DIR|CLAUDE_PLUGIN_DATA|user_config\.[^}]*)\}/;

/** What leaves an exec-form argument open: a placeholder, or a part env -S expands. */
const EXEC_FORM_OPEN = new RegExp(
  `${EXPANDED}|${EXEC_FORM_PLACEHOLDER.source}`,
);

/** The lists whose entries are folders, where a file never counts. */
const FOLDER_LISTS = new Set([
  "PATH",
  "CDPATH",
  "MANPATH",
  "INFOPATH",
  "LD_LIBRARY_PATH",
  "DYLD_LIBRARY_PATH",
  "PKG_CONFIG_PATH",
]);

/** A case statement's opening, up to "in". */
const CASE =
  /(?<![^\s;&|()])case\s+(?:"(?:[^"\\]|\\.)*"|'[^']*'|\\.|[^\s"'\\])+\s+in(?![^\s;&|()])/y;

/** The word that ends a case statement. */
const ESAC = /(?<![^\s;&|()])esac(?![^\s;&|()])/y;

/** Whether an odd run of backslashes escapes the character at an index. */
function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;

  while (text.charAt(index - backslashes - 1) === "\\") {
    backslashes++;
  }

  return backslashes % 2 === 1;
}

/**
 * Whether a "#" at an index starts a comment: it follows a separator, or
 * starts the text, once each backslash and line break is taken out.
 */
function startsComment(text: string, index: number): boolean {
  let before = index - 1;

  while (text.charAt(before) === "\n" && isEscaped(text, before)) {
    before -= 2;
  }

  return /^[\s;&|()]?$/.test(text.charAt(before)) && !isEscaped(text, before);
}

/** Whether a sticky pattern matches the text at an index. */
function startsAt(pattern: RegExp, text: string, index: number): boolean {
  pattern.lastIndex = index;

  return pattern.test(text);
}

/** A heredoc operator and its delimiter word, quoted in part or not. */
const HEREDOC =
  /<<(-?)[ \t]*((?:\$'(?:[^'\\\n]|\\.)*'|'[^'\n]*'|"(?:[^"\\\n]|\\.)*"|\\.|[^\s;&|<>()'"\\])+)/y;

/** A heredoc, by the line that ends its body. */
interface Heredoc {
  delimiter: string;
  stripsIndent: boolean;
  /** Whether the body expands, as when no quote marks the word. */
  expands: boolean;
}

/** The quote state of an unquoted heredoc body, which expands like "...". */
const BODY = "<<";

/** The quote state inside $'...', which reads backslash escapes. */
const ANSI_C = "$'";

/** The escapes of one character that a $'...' string decodes. */
const ANSI_C_ESCAPES = new Map([
  ["a", "\x07"],
  ["b", "\b"],
  ["e", "\x1b"],
  ["E", "\x1b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["v", "\v"],
  ["\\", "\\"],
  ["'", "'"],
  ['"', '"'],
  ["?", "?"],
]);

const ANSI_C_ESCAPE =
  /\\(?:([0-7]{1,3})|x([\dA-Fa-f]{1,2})|u([\dA-Fa-f]{1,4})|U([\dA-Fa-f]{1,8})|c([^])|([^]))/g;

/**
 * What a $'...' string holds, its escapes decoded as Bash decodes them:
 * an octal or hex escape names a byte, the bytes read as UTF-8, and a NUL
 * byte ends the string.
 */
function ansiCValue(body: string): string {
  const encoder = new TextEncoder();
  const bytes: number[] = [];
  let decoded = 0;

  for (const escape of body.matchAll(ANSI_C_ESCAPE)) {
    bytes.push(
      ...encoder.encode(body.slice(decoded, escape.index)),
      ...escapeBytes(escape, encoder),
    );
    decoded = escape.index + escape[0].length;
  }

  bytes.push(...encoder.encode(body.slice(decoded)));

  const end = bytes.indexOf(0);

  return new TextDecoder().decode(
    new Uint8Array(end === -1 ? bytes : bytes.slice(0, end)),
  );
}

function escapeBytes(
  [escape, octal, hex, unicode, longUnicode, control, other]: RegExpExecArray,
  encoder: TextEncoder,
): Iterable<number> {
  if (octal !== undefined) {
    return [Number.parseInt(octal, 8) & 0xff];
  }

  if (hex !== undefined) {
    return [Number.parseInt(hex, 16)];
  }

  if (control !== undefined) {
    return [control === "?" ? 0x7f : control.charCodeAt(0) & 0x1f];
  }

  const code = Number.parseInt(unicode ?? longUnicode ?? "", 16);
  const character =
    other === undefined
      ? code > 0x10ffff
        ? escape
        : String.fromCodePoint(code)
      : (ANSI_C_ESCAPES.get(other) ?? escape);

  return encoder.encode(character);
}

/** The word with its quotes and escapes taken off, as the shell reads it. */
function withQuotesRemoved(word: string): string {
  return word.replaceAll(
    /\$'((?:[^'\\]|\\.)*)'|'([^']*)'|"((?:[^"\\]|\\.)*)"|\\(.)/g,
    (
      _part,
      ansiC?: string,
      single?: string,
      double?: string,
      escaped?: string,
    ) =>
      (ansiC === undefined ? undefined : ansiCValue(ansiC)) ??
      single ??
      double?.replace(ESCAPE_IN_DOUBLE_QUOTES, "$1") ??
      escaped ??
      "",
  );
}

/**
 * Where the heredoc bodies that start at a line end. When the text ends in
 * a body, the heredoc it belongs to and where that body starts.
 */
function heredocBodiesEnd(
  text: string,
  start: number,
  heredocs: Heredoc[],
): { end: number; open?: Heredoc } {
  let lineStart = start;

  for (const heredoc of heredocs) {
    const { delimiter, stripsIndent } = heredoc;
    const bodyStart = lineStart;

    for (;;) {
      let lineEnd = text.indexOf("\n", lineStart);

      // An unquoted body joins a line its backslash continues first.
      while (heredoc.expands && lineEnd !== -1 && isEscaped(text, lineEnd)) {
        lineEnd = text.indexOf("\n", lineEnd + 1);
      }

      if (lineEnd === -1) {
        return { end: bodyStart, open: heredoc };
      }

      const line = text.slice(lineStart, lineEnd).replaceAll("\\\n", "");

      lineStart = lineEnd + 1;

      // <<- strips the leading tabs.
      if ((stripsIndent ? line.replace(/^\t+/, "") : line) === delimiter) {
        break;
      }
    }
  }

  return { end: lineStart };
}

/**
 * Reads shell text to its end. A command substitution, $( ) or ` `, reads
 * in a quote context of its own, even inside double quotes.
 */
function shellContextAt(text: string): ShellContext {
  const prose = {
    quote: "",
    openQuote: "",
    isProse: true,
    expands: false,
    closers: [],
    quotesOutside: [],
    quoteStart: -1,
  };
  // Each open substitution, group or expansion, with what closes it and the
  // quote to return to.
  const outer: { closer: string; quote: string; quoteStart: number }[] = [];
  const heredocs: Heredoc[] = [];
  let quote = "";
  let quoteStart = -1;

  for (let index = 0; index < text.length; index++) {
    const char = text.charAt(index);
    const opened = outer.at(-1);

    if (quote === "'") {
      quote = char === "'" ? "" : quote;
    } else if (quote === ANSI_C) {
      // An escaped quote, as in $'it\'s', leaves it open.
      index += char === "\\" ? 1 : 0;
      quote = char === "'" ? "" : quote;
    } else if (char === "\\") {
      index++;
    } else if (
      text.startsWith("$((", index) ||
      (quote === "" && text.startsWith("((", index))
    ) {
      // Arithmetic, where << shifts bits.
      const end = text.indexOf("))", index);

      if (end === -1) {
        break;
      }

      index = end + 1;
    } else if (char === "$" && text.charAt(index + 1) === "(") {
      outer.push({ closer: ")", quote, quoteStart });
      quote = "";
      index++;
    } else if (char === "$" && text.charAt(index + 1) === "{") {
      outer.push({ closer: "}", quote, quoteStart });
      quote = "";
      index++;
    } else if (char === "}" && quote === "" && opened?.closer === "}") {
      ({ quote, quoteStart } = outer.pop() ?? { quote: "", quoteStart: -1 });
    } else if (char === "`" && quote === "" && opened?.closer === "`") {
      ({ quote, quoteStart } = outer.pop() ?? { quote: "", quoteStart: -1 });
    } else if (char === "`") {
      outer.push({ closer: "`", quote, quoteStart });
      quote = "";
    } else if (quote === '"') {
      quote = char === '"' ? "" : quote;
    } else if (quote === BODY) {
      // The body is text, past its substitutions.
    } else if (char === "\n" && heredocs.length > 0) {
      const bodies = heredocBodiesEnd(text, index + 1, heredocs.splice(0));

      // The text ends in a body. A quoted delimiter keeps it all text, and an
      // unquoted one runs its substitutions.
      if (bodies.open?.expands === false) {
        return prose;
      }

      quote = bodies.open === undefined ? quote : BODY;
      index = bodies.end - 1;
    } else if (text.startsWith("<<<", index)) {
      // A here-string, which opens no heredoc body.
      index += 2;
    } else if (text.startsWith("<<", index)) {
      HEREDOC.lastIndex = index;

      const [heredoc, dash, word] = HEREDOC.exec(text) ?? [];

      if (heredoc !== undefined && word !== undefined) {
        heredocs.push({
          delimiter: withQuotesRemoved(word),
          stripsIndent: dash === "-",
          expands: !/['"\\]/.test(word),
        });
        index += heredoc.length - 1;
      }
    } else if (startsAt(CASE, text, index)) {
      // A pattern's ")" inside a case closes nothing, so the case closes at
      // esac.
      outer.push({ closer: "esac", quote, quoteStart });
      index += 3;
    } else if (opened?.closer === "esac" && startsAt(ESAC, text, index)) {
      outer.pop();
      index += 3;
    } else if (char === "(" && outer.length > 0) {
      outer.push({ closer: ")", quote, quoteStart });
    } else if (char === ")" && opened?.closer === ")") {
      ({ quote, quoteStart } = outer.pop() ?? { quote: "", quoteStart: -1 });
    } else if (char === '"' || char === "'") {
      quote =
        char === "'" &&
        text.charAt(index - 1) === "$" &&
        !isEscaped(text, index - 1)
          ? ANSI_C
          : char;
      quoteStart = quote === ANSI_C ? index - 1 : index;
    } else if (
      char === "#" &&
      opened?.closer !== "}" &&
      startsComment(text, index)
    ) {
      const lineEnd = text.indexOf("\n", index);

      if (lineEnd === -1) {
        return prose;
      }

      index = lineEnd - 1;
    }
  }

  // The text ends in a heredoc body, whose variables expand.
  if (quote === BODY) {
    return { ...prose, expands: true };
  }

  // $'...' reads as '...', its escapes as written.
  const openQuote = quote === ANSI_C ? "'" : quote;
  // Inside ${ }, the quote around the expansion still holds. In a heredoc
  // body, the word reads unquoted.
  let quoteAround = openQuote;

  for (const opened of outer.toReversed()) {
    if (quoteAround !== "" || opened.closer !== "}") {
      break;
    }

    quoteAround = opened.quote;
  }

  return {
    quote: quoteAround === BODY ? "" : quoteAround,
    openQuote,
    isProse: false,
    expands: openQuote !== "'",
    closers: outer.map(({ closer }) => closer),
    quotesOutside: outer.map(({ quote: outside }) => outside),
    quoteStart,
  };
}

/**
 * Words another command can follow, such as env, exec or if. Options may
 * come between them and the command.
 */
const COMMAND_PREFIX =
  /^(?:[A-Za-z_]\w*\+?=.*|(?:.*\/)?(?:exec|env|command|nohup|sudo|time)|if|then|elif|else|do|while|until|!|\{)$/;

/**
 * A redirection operator, a shell word with its quotes, or a character
 * that ends a command.
 */
const SHELL_TOKEN =
  /\d*(?:&>>?|[<>]&|>>|>\||<<[-<]?|<>|[<>])|(?:\$\((?:[^()]|\([^()]*\))*\)|`[^`]*`|\$'(?:[^'\\]|\\[^])*'|[^\s'"\\;&|()`<>]|\\[^]|'[^']*'|"(?:[^"\\]|\\[^])*")+|[;&|()`\n]/g;
const COMMAND_END = /^[;&|()`\n]$/;
const REDIRECTION = /^\d*[<>&]/;

/**
 * The tokens of the command the text's last line ends in, with their
 * quotes, after line continuations join. Earlier lines may hold heredoc
 * bodies, which are no shell syntax. A redirection operator stays in,
 * followed by its target.
 */
function commandTokens(text: string): string[] {
  const joined = text.replaceAll("\\\n", "");
  const tokens =
    joined.slice(joined.lastIndexOf("\n") + 1).match(SHELL_TOKEN) ?? [];

  return tokens.slice(
    tokens.findLastIndex((token) => COMMAND_END.test(token)) + 1,
  );
}

/** The tokens without each redirection and its target, as in > /dev/null. */
function withoutRedirections(tokens: readonly string[]): string[] {
  return tokens.filter(
    (token, index) =>
      !REDIRECTION.test(token) && !REDIRECTION.test(tokens[index - 1] ?? ""),
  );
}

/** A part of a shell word: quoted (a quote left open included), escaped or plain. */
const WORD_PART =
  /\$'((?:[^'\\]|\\[^])*)'?|'([^']*)'?|"((?:[^"\\]|\\[^])*)"?|\\([^])|((?:(?!\$')[^\s'"\\;&|()<>`])+)/gy;

/**
 * The value of the shell word the text starts with, its quoting taken off.
 * With marksExpansions, each part the shell expands starts with EXPANDED,
 * for a reader that gets the word from this shell.
 */
function wordValue(text: string, { marksExpansions = false } = {}): string {
  const marked = (part: string) =>
    marksExpansions
      ? part.replaceAll(EXPANSION_START, (start) =>
          start.startsWith("\\") ? start : `${EXPANDED}${start}`,
        )
      : part;

  return [...text.matchAll(WORD_PART)]
    .map(
      ([, ansiC, single, double, escaped, plain]) =>
        (ansiC === undefined ? undefined : ansiCValue(ansiC)) ??
        single ??
        (double === undefined
          ? undefined
          : withDoubleQuotesTakenOff(marked(double))) ??
        (escaped === "\n" ? "" : escaped) ??
        (plain === undefined ? undefined : marked(plain)) ??
        "",
    )
    .join("");
}

/** Where the shell expands a part of a word: a $ before a name or a bracket, or a backtick. */
const EXPANSION_START = /\\[^]|\$(?=[{(\w@*#?$!-])|`/g;

/** Double-quoted text as the shell reads it, each backslash and line break dropped. */
function withDoubleQuotesTakenOff(text: string): string {
  return text.replaceAll(/\\([\\"$`\n])/g, (_escape, char: string) =>
    char === "\n" ? "" : char,
  );
}

/** Text that ends where a shell word starts. */
const AT_WORD_START = /^$|[\s;&|(`]$/;

/** What stands in for the operand a shell's -c script would be. */
const SCRIPT_MARK = "\uE004";

/**
 * A word the command in the text hands on with the variable in it, read
 * with the shell's quoting taken off: a -c script for another shell, as in
 * bash -c '<script>', or a word env -S splits its command line into, as in
 * env -S 'cat <path>'. The shell word may join quoted parts, as in
 * 'cat "'"$VAR"'/file"'.
 */
interface NestedWord {
  /** The word's text before the variable. */
  textBefore: string;
  /** The word's text after the variable. */
  after: string;
  /** Whether the word is a script for another shell, or else an argument. */
  isScript: boolean;
  /** The list an argument such as PATH=<path> names for env. */
  list: string | undefined;
  /** Whether env -S expands a ${NAME} there, as it does outside single quotes. */
  envExpands: boolean;
}

function nestedWord(textBefore: string, after: string): NestedWord | undefined {
  const { openQuote, quoteStart } = shellContextAt(textBefore);
  const partStart = openQuote === "'" || openQuote === '"' ? quoteStart : -1;
  // A $'...' part reads on with its escapes decoded.
  const opener = textBefore.startsWith("$'", partStart) ? "$'" : openQuote;
  const head = (
    partStart === -1 ? textBefore : textBefore.slice(0, partStart)
  ).replaceAll("\\\n", "");
  const tokens = commandTokens(head);
  // The parts of the word that come before the one the variable sits in.
  const joined = AT_WORD_START.test(head) ? "" : (tokens.pop() ?? "");
  const [command = "", ...args] =
    withoutRedirections(tokens).map(withQuotesRemoved);
  // A backslash before the variable's "$" comes off with the quoting.
  const partBefore =
    partStart === -1
      ? ""
      : wordValue(`${textBefore.slice(partStart)}$`).slice(0, -1);
  const valueBefore = `${wordValue(joined)}${partBefore}`;
  const valueAfter = wordValue(partStart === -1 ? after : `${opener}${after}`, {
    marksExpansions: true,
  });
  const word = `${valueBefore}${SCRIPT_MARK}${valueAfter}`;
  const isSplit = commandStart([command, ...args, word]).commandLine === word;
  const [nestedCommand = "", ...nestedArgs] = withSplitStrings([
    command,
    ...args,
    word,
  ]).filter((each) => typeof each === "string");
  const nested = nestedArgs.find((each) => each.includes(SCRIPT_MARK));
  const isScript =
    nested !== undefined &&
    execFormScript(nestedCommand, nestedArgs) === nested;

  if (!isSplit && !isScript) {
    return undefined;
  }

  const [wordBefore = "", wordAfter = ""] = (nested ?? "").split(SCRIPT_MARK);

  return {
    textBefore: wordBefore,
    after: wordAfter,
    isScript,
    list: execFormAssignments(nestedCommand, nestedArgs).has(nested)
      ? LITERAL_PATH_LIST.exec(wordBefore)?.[1]
      : undefined,
    envExpands: isSplit && splitString(valueBefore).expandsAtEnd,
  };
}

/**
 * The text with each backslash and line break the shell joins taken out.
 * Single quotes keep both, so a quote the text starts inside counts.
 */
function withContinuationsJoined(text: string, quote: string): string {
  let joined = "";
  let open = quote;

  for (let index = 0; index < text.length; index++) {
    const char = text.charAt(index);

    if (open !== "'" && char === "\\") {
      joined +=
        text.charAt(index + 1) === "\n" ? "" : text.slice(index, index + 2);
      index++;
      continue;
    }

    if (char === open) {
      open = "";
    } else if (open === "" && (char === "'" || char === '"')) {
      open = char;
    }

    joined += char;
  }

  return joined;
}

/**
 * The text without the brace that closes the ${ } it starts inside, so the
 * word goes on past a default, as in ${DIR:-<root>/scripts}/run.sh. The
 * quote given takes the brace's place, so a word read from inside a quote
 * in the default goes on inside the quote around the ${ }.
 */
function withoutClosingBrace(
  text: string,
  openQuote: string,
  quoteOutside = "",
): string {
  let depth = 0;
  let quote = openQuote;

  for (let index = 0; index < text.length; index++) {
    const char = text.charAt(index);

    if (quote === "'") {
      quote = char === "'" ? "" : quote;
    } else if (char === "\\") {
      index++;
    } else if (quote === '"') {
      quote = char === '"' ? "" : quote;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (text.startsWith("${", index)) {
      depth++;
      index++;
    } else if (char === "}") {
      if (depth === 0) {
        return `${text.slice(0, index)}${quoteOutside}${text.slice(index + 1)}`;
      }

      depth--;
    }
  }

  return text;
}

/** How to read a shell word. */
interface WordReading {
  kind: "code" | "shell";
  /** Whether a backtick opens a command substitution, which leaves the path open. */
  backtickOpens: boolean;
  /** How many brace expansions the word sits in. */
  braceDepth: number;
  /** Whether "*", "?" and "[" are part of the file name, as in an assignment. */
  globsLiteral: boolean;
}

/**
 * What leaves a path open in an assignment, where no glob expands. A brace
 * still may, as after export.
 */
const OPEN_PART_IN_ASSIGNMENT = /[{$]/;

/**
 * The tokens of the line before the shell word the text ends in, and the
 * part of that word the text holds, outside the quote it ends in.
 */
function wordAtEnd(
  textBefore: string,
  { openQuote, quoteStart }: ShellContext,
): { tokensBefore: string[]; wordSoFar: string } {
  const head = (
    openQuote === "" ? textBefore : textBefore.slice(0, quoteStart)
  ).replaceAll("\\\n", "");
  const tokens =
    head.slice(head.lastIndexOf("\n") + 1).match(SHELL_TOKEN) ?? [];

  return AT_WORD_START.test(head)
    ? { tokensBefore: tokens, wordSoFar: "" }
    : { tokensBefore: tokens.slice(0, -1), wordSoFar: tokens.at(-1) ?? "" };
}

/**
 * How many brace expansions a word sits in, given its part so far, as in
 * {a.md,"<path>, or zero or less outside one. The path reads on past each
 * closing brace.
 */
function braceDepth(wordSoFar: string): number {
  // Quotes, escapes and ${ } hold no brace of an expansion.
  const braces = wordSoFar.replaceAll(
    /'[^']*'|"(?:[^"\\]|\\[^])*"|\\[^]|\$\{[^}]*\}?/g,
    "",
  );

  return braces.split("{").length - braces.split("}").length;
}

/** A part of a shell word a brace expansion reads whole: a quote, an escape or a ${ }. */
const BRACE_PART =
  /\$'(?:[^'\\]|\\[^])*'?|'[^']*'?|"(?:[^"\\]|\\[^])*"?|\\[^]|\$\{(?:[^{}]|\{[^{}]*\})*\}?|[^]/gy;

/**
 * Where the text, which starts inside a brace expansion, has the first of
 * the stops that belongs to that expansion, from the index on, or -1 when
 * the word ends first.
 */
function braceStop(text: string, stops: string, from: number): number {
  let nesting = 0;

  for (const { 0: part, index } of text.slice(from).matchAll(BRACE_PART)) {
    if (/^[\s;&|()<>`]$/.test(part)) {
      return -1;
    }

    if (nesting === 0 && stops.includes(part)) {
      return from + index;
    }

    nesting += part === "{" ? 1 : part === "}" ? -1 : 0;
  }

  return -1;
}

/**
 * The text a path in brace expansions reads, the other alternatives of
 * each taken out, as /README.md for /README,<other>}.md.
 */
function withinBraceAlternative(text: string, depth: number): string {
  let alternative = text;

  for (let level = 0; level < depth; level++) {
    const end = braceStop(alternative, ",}", 0);
    const close =
      alternative.charAt(end) === ","
        ? braceStop(alternative, "}", end + 1)
        : end;

    if (close === -1) {
      return alternative;
    }

    alternative = `${alternative.slice(0, end)}${alternative.slice(close + 1)}`;
  }

  return alternative;
}

/** The [[ ]] operators whose right operand is a pattern, which still globs. */
const PATTERN_OPERATOR = /^(?:==?|!=|=~)$/;

/**
 * Whether a word is a [[ ]] operand, given the tokens before it, as in
 * [[ -f <path> ]]. The shell expands no glob there, unless the operand is
 * a pattern to match.
 */
function isTestOperand(tokensBefore: readonly string[]): boolean {
  const opens = tokensBefore.lastIndexOf("[[");

  if (opens === -1 || opens < tokensBefore.lastIndexOf("]]")) {
    return false;
  }

  const commandAt =
    tokensBefore
      .slice(0, opens)
      .findLastIndex((token) => COMMAND_END.test(token)) + 1;

  // [[ is a keyword only where a command starts, as in if [[ or ! [[.
  return (
    commandStart(tokensBefore.slice(commandAt, opens)).start ===
      opens - commandAt && !PATTERN_OPERATOR.test(tokensBefore.at(-1) ?? "")
  );
}

/**
 * The characters that end an unquoted word: a shell's own in a shell
 * block, and the punctuation that ends a path in other code.
 */
const WORD_END: Record<"code" | "shell", string> = {
  shell: String.raw`\s"'\x60()<>|;&\\`,
  code: String.raw`\s"'\x60()\]<>|,;:#!&\\`,
};

/** The operator of a Bash extended glob, before its "(". */
const EXTENDED_GLOB = /[@+!]$/;

/** A backslash escape that double quotes keep in a shell word. */
const ESCAPE_IN_DOUBLE_QUOTES = /\\([\\"$`])/g;

/**
 * The shell word at the start of a line, up to the first unquoted
 * character in WORD_END for its kind. Quotes and escapes keep a glob or a "$" in it
 * literal, while a placeholder such as <name>, an unquoted glob or a
 * variable leaves it open.
 */
function shellWord(
  written: string,
  { kind, backtickOpens, braceDepth: depth, globsLiteral }: WordReading,
): NamedPath {
  const text = withinBraceAlternative(written, depth);
  const parts = new RegExp(
    String.raw`\$'((?:[^'\\\n]|\\.)*)'|'([^'\n]*)'|"((?:[^"\\\n]|\\.)*)"|\\(.)|(<[^\s<>/]*>)|((?:(?!\$')[^${WORD_END[kind]}])+)`,
    "y",
  );
  let path = "";
  let open = -1;
  let end = 0;
  let lastPlain = "";

  for (let part = parts.exec(text); part !== null; part = parts.exec(text)) {
    const [, ansiC, singleQuoted, double, escaped, placeholder, plain] = part;

    lastPlain = plain ?? "";
    // A $'...' string reads as a single-quoted one once its escapes decode.
    const single = ansiC === undefined ? singleQuoted : ansiCValue(ansiC);

    // In a shell block, a placeholder such as <name> starts a part of the
    // path. Elsewhere there "<" redirects.
    if (kind === "shell" && placeholder !== undefined && !path.endsWith("/")) {
      break;
    }

    const literal =
      single ??
      double?.replace(ESCAPE_IN_DOUBLE_QUOTES, "$1") ??
      escaped ??
      placeholder ??
      plain ??
      "";
    let openAt = -1;

    if (placeholder !== undefined) {
      openAt = 0;
    } else if (plain !== undefined) {
      openAt = plain.search(globsLiteral ? OPEN_PART_IN_ASSIGNMENT : OPEN_PART);
    } else if (single !== undefined) {
      openAt = single.search(/[<\uE005]/);
    } else if (double !== undefined) {
      // An escape counts as one character, as it does in the literal.
      openAt = double.replace(ESCAPE_IN_DOUBLE_QUOTES, "_").search(/[<$`]/);
    }

    if (open === -1 && openAt !== -1) {
      open = path.length + openAt;
    }

    path += literal;
    end = parts.lastIndex;
  }

  if (backtickOpens && open === -1 && text.charAt(end) === "`") {
    open = path.length;
  }

  // An extended glob, as in @(lint|test).sh, opens at its operator.
  if (
    open === -1 &&
    EXTENDED_GLOB.test(lastPlain) &&
    text.charAt(end) === "("
  ) {
    open = path.length - 1;
  }

  return {
    path: path.replaceAll(EXPANDED, ""),
    knownPath: foldersBefore(path, open),
  };
}

/**
 * The path code names right after a variable, given the line before the
 * variable. Code reads as a shell reads it, so a quote opened earlier in
 * the word, as in "--config=${CLAUDE_PLUGIN_ROOT}/my config.json", an
 * escaped space or an escaped line break keeps the path whole. Inside a
 * quote, a quote right before the variable opens the innermost string, as
 * in code a shell passes on:
 * python3 -c 'open("${CLAUDE_PLUGIN_ROOT}/data.json")'. A comment reads
 * as prose.
 */
function pathInCode(
  textBefore: string,
  after: string,
  kind: "code" | "shell",
): NamedPath | undefined {
  // The scanner reads a backslash and line break as an escape, so a comment
  // still ends at its line.
  const context = shellContextAt(textBefore);
  const previous = textBefore.slice(-1);

  // An unquoted heredoc body joins a line its backslash continues.
  if (context.isProse) {
    return pathInText(
      textBefore,
      context.expands ? after.replaceAll("\\\n", "") : after,
    );
  }

  const handedOn = nestedWord(textBefore, after);

  if (handedOn?.isScript) {
    return pathInCode(handedOn.textBefore, handedOn.after, "shell");
  }

  if (handedOn !== undefined) {
    return pathInLiteral(handedOn.after, handedOn.list);
  }

  const quote =
    context.quote !== "" && (previous === '"' || previous === "'")
      ? previous
      : context.quote;
  const assigned = assignedName(textBefore);
  const { tokensBefore, wordSoFar } = wordAtEnd(textBefore, context);
  // A PATH-style assignment lists entries, each up to the next ":", which
  // closes the quote it leaves open.
  const list =
    assigned !== undefined && LIST_NAME.test(assigned) ? assigned : undefined;
  const listed =
    list === undefined ? undefined : after.split(LIST_SEPARATOR)[0];
  const element =
    listed === undefined
      ? after
      : `${listed}${shellContextAt(`${textBefore}${listed}`).openQuote}`;
  // The word goes on past the closing brace of each ${ } around the path.
  const expansions =
    context.closers.length -
    (context.closers.findLastIndex((closer) => closer !== "}") + 1);
  // A quote opened in a default, as in "${FILE:-"<path>"}", closes before
  // the brace, where the quote around that ${ } holds again. An unquoted
  // default reads in the quote around it.
  let joined = withContinuationsJoined(element, context.openQuote);
  let quoteInside = context.openQuote;

  for (const quoteOutside of context.quotesOutside
    .slice(context.quotesOutside.length - expansions)
    .toReversed()) {
    joined = withoutClosingBrace(
      joined,
      quoteInside,
      quoteInside === "" ? "" : quoteOutside,
    );
    quoteInside = quoteInside === "" ? quoteOutside : quoteInside;
  }
  const reading: WordReading = {
    kind,
    // In a shell block, a backtick opens a command substitution unless it
    // closes the one the path sits in.
    backtickOpens: kind === "shell" && context.closers.at(-1) !== "`",
    braceDepth: braceDepth(wordSoFar),
    // A shell expands no glob in an assignment or a [[ ]] operand.
    globsLiteral:
      kind === "shell" &&
      (assigned !== undefined || isTestOperand(tokensBefore)),
  };

  // In "...", an escaped quote opens a quote of a nested command, as in
  // bash -c "cat \"<path>\"" or "`cat \"<path>\"`", so the outer quoting
  // comes off first.
  const isInDoubleQuotes =
    context.openQuote === '"' ||
    (context.openQuote === "" &&
      context.closers.at(-1) === "`" &&
      context.quotesOutside.at(-1) === '"');

  if (
    isInDoubleQuotes &&
    previous === '"' &&
    isEscaped(textBefore, textBefore.length - 1)
  ) {
    const nested = /^(?:[^"\\]|\\.)*/.exec(joined)?.[0] ?? "";
    const word = shellWord(
      `"${nested.replace(ESCAPE_IN_DOUBLE_QUOTES, "$1")}`,
      reading,
    );

    return word.path.startsWith("/") ? word : undefined;
  }

  // A $'...' string decodes its escapes.
  const opener =
    quote === "'" && textBefore.startsWith("$'", context.quoteStart)
      ? "$'"
      : quote;
  const quoted =
    quote === "" ? undefined : shellWord(`${opener}${joined}`, reading);
  // A quote that does not close on its line ends the word.
  const word =
    quoted === undefined || quoted.path === ""
      ? shellWord(joined, reading)
      : quoted;

  if (!word.path.startsWith("/")) {
    return undefined;
  }

  return FOLDER_LISTS.has(list ?? "") && !word.path.endsWith("/")
    ? {
        path: `${word.path}/`,
        knownPath:
          word.knownPath === word.path ? `${word.path}/` : word.knownPath,
      }
    : word;
}

/** Each reader takes the text before a variable and the text after it. */
const PATH_READERS: Record<
  PathKind,
  (textBefore: string, after: string) => NamedPath | undefined
> = {
  text: pathInText,
  code: (textBefore, after) => pathInCode(textBefore, after, "code"),
  shell: (textBefore, after) => pathInCode(textBefore, after, "shell"),
  hook: (textBefore, after) => pathInCode(textBefore, after, "shell"),
  link: pathInDestination,
  literal: (_textBefore, after) => pathInLiteral(after),
  assignment: (textBefore, after) =>
    pathInLiteral(after, LITERAL_PATH_LIST.exec(textBefore)?.[1]),
};

/**
 * Each string in a YAML value, nested ones included, with the key it sits
 * under and the mapping that holds that key.
 */
function yamlStrings(
  value: unknown,
  key: string,
  holder: unknown,
  seen = new Map<object, { key: string; holder: unknown }[]>(),
): { text: string; key: string; holder: unknown }[] {
  if (typeof value === "string") {
    return [{ text: value, key, holder }];
  }

  if (typeof value !== "object" || value === null) {
    return [];
  }

  // A YAML alias repeats a value, so each is read once under each key and
  // mapping that holds it, and a value that holds itself ends.
  const places = seen.get(value) ?? [];

  if (places.some((place) => place.key === key && place.holder === holder)) {
    return [];
  }

  seen.set(value, [...places, { key, holder }]);

  if (Array.isArray(value)) {
    return value.flatMap((item: unknown) =>
      yamlStrings(item, key, holder, seen),
    );
  }

  return Object.entries(value).flatMap(([itemKey, item]) =>
    yamlStrings(item, itemKey, value, seen),
  );
}

const onItsOwnLines = (children: string) => `\n${children}\n`;

/** What stands in for a tab, which Bun.markdown leaves as written. */
const TAB_STAND_IN = "\uE003";

/** The code blocks Bun.markdown reports, in document order. */
function codeBlocks(markdown: string): string[] {
  const found: string[] = [];

  Bun.markdown.render(markdown, {
    code: (children) => {
      found.push(children);
      return "";
    },
  });

  return found;
}

/** Text with each leading tab turned into spaces, to the next stop of 4. */
function withLeadingTabsExpanded(text: string): string {
  return text.replaceAll(/^[ \t]+/gm, (indent) => {
    let column = 0;

    for (const char of indent) {
      column = char === "\t" ? column + 4 - (column % 4) : column + 1;
    }

    return " ".repeat(column);
  });
}

/**
 * Each code block as the source writes it, tabs included, by the text
 * Bun.markdown reports for it, which has each leading tab turned into
 * spaces. A parse with each tab stood in for gives the blocks as written,
 * and a block matches the one it expands to. Each tagged variable makes
 * its block unique. A block that parse reads differently, such as one a
 * tab indents, matches none.
 */
function codeAsWritten(markdown: string): Map<string, string> {
  if (!markdown.includes("\t")) {
    return new Map();
  }

  return new Map(
    codeBlocks(markdown.replaceAll("\t", TAB_STAND_IN)).map((block) => {
      const written = block.replaceAll(TAB_STAND_IN, "\t");

      return [withLeadingTabsExpanded(written), written];
    }),
  );
}

/**
 * The text of a Markdown document as a parser reads it, each block on
 * lines of its own, and the code and link destinations it sets aside.
 */
function parsedText(markdown: string): { text: string; chunks: Passage[] } {
  const chunks: Passage[] = [];
  const titles: string[] = [];
  const written = codeAsWritten(markdown);
  const setAside = (text: string, kind: PathKind) => {
    chunks.push({ text, kind });
    return "\n";
  };

  const text = Bun.markdown.render(markdown, {
    heading: onItsOwnLines,
    paragraph: onItsOwnLines,
    blockquote: onItsOwnLines,
    code: (children, meta) => {
      const language = meta?.language ?? "";
      // Bun.markdown turns a leading tab into spaces, which <<- never strips,
      // so the block reads as written where codeAsWritten finds it.
      const code = written.get(children) ?? children;

      // Each transcript line reads on its own, so output never opens a
      // quote for the next command. A line after a prompt is a command, and
      // any other is output, which reads as prose.
      if (TRANSCRIPT_LANGUAGE.test(language)) {
        for (const line of code.split(/(?<!\\)\n/)) {
          const prompt = PROMPT.exec(line)?.[0];

          chunks.push(
            prompt === undefined
              ? { text: line, kind: "text" }
              : { text: line.slice(prompt.length), kind: "shell" },
          );
        }

        return "\n";
      }

      return setAside(code, SCRIPT_LANGUAGE.test(language) ? "shell" : "code");
    },
    codespan: (children) => setAside(children, "code"),
    html: onItsOwnLines,
    list: onItsOwnLines,
    listItem: onItsOwnLines,
    table: onItsOwnLines,
    tr: onItsOwnLines,
    th: onItsOwnLines,
    td: onItsOwnLines,
    link: (children, { href, title }) => {
      chunks.push({ text: href, kind: "link" });
      titles.push(title ?? "");

      // An autolink's label is its destination, which reads as one.
      return children === href ? "" : children;
    },
    image: (children, { src, title }) => {
      chunks.push({ text: src, kind: "link" });
      titles.push(title ?? "");
      return children;
    },
  });

  return { text: [text, ...titles].join("\n"), chunks };
}

/**
 * Where the line holding an index starts, with lines that an escaped line
 * break continues joined to it.
 */
function logicalLineStart(text: string, index: number): number {
  let start = text.lastIndexOf("\n", index - 1);

  while (start > 0 && text.charAt(start - 1) === "\\") {
    start = text.lastIndexOf("\n", start - 1);
  }

  return start + 1;
}

/**
 * A link reference definition up to its destination, which can start on
 * the next line.
 */
const REFERENCE_DEFINITION =
  /(?:^|\n)(?:[ \t]*(?:>|[-*+]|\d{1,9}[.)])(?=[ \t]))*[ \t]*\[(?:[^\]\\]|\\.)+\]:[ \t]*(?:\n[ \t>]*)?$/;

/**
 * The path a variable the parser drops names, such as one in a link
 * definition no link uses, read from the raw lines up to it.
 */
function unparsedPath(linesBefore: string, after: string): Reading {
  const destinationStart = linesBefore.search(/\S*$/);

  if (!REFERENCE_DEFINITION.test(linesBefore.slice(0, destinationStart))) {
    return {
      named: pathInText(
        linesBefore.slice(linesBefore.lastIndexOf("\n") + 1),
        after,
      ),
      kind: "text",
    };
  }

  const opened = linesBefore.slice(destinationStart);
  const isAngled = opened.startsWith("<");
  const destination = after.split(isAngled ? ">" : /\s/)[0] ?? "";

  return {
    named: pathInDestination(isAngled ? opened.slice(1) : opened, destination),
    kind: "link",
  };
}

/** The path a variable occurrence names, and how it read. */
interface Reading {
  named: NamedPath | undefined;
  kind: PathKind;
}

/**
 * The readings of each variable occurrence, by its index. A YAML alias puts
 * one occurrence in more than one field.
 */
type ReadPaths = Map<number, Reading[]>;

/** Marks each variable with its index, so a parsed passage maps back to it. */
function withTags(source: string, occurrences: RegExpExecArray[]): string {
  return occurrences.reduceRight(
    (text, { index }, position) =>
      `${text.slice(0, index)}${OPEN_TAG}${position}${CLOSE_TAG}${text.slice(index)}`,
    source,
  );
}

/**
 * Whether a variable, as the text spells it, reaches what reads the path.
 * Claude Code writes ${NAME} into Markdown and exec-form arguments. A
 * shell-form hook gets no such writing, so its shell expands both
 * spellings from the environment, as it expands a bare $CLAUDE_PLUGIN_ROOT
 * anywhere: outside single quotes and comments, in a command or an
 * unquoted heredoc body. env -S expands ${NAME} in its command line.
 */
function reachesCommand(
  variable: string,
  kind: PathKind,
  textBefore: string,
): boolean {
  if (variable.startsWith("${") && kind !== "hook") {
    return true;
  }

  if (kind !== "shell" && kind !== "hook") {
    return false;
  }

  // Each shell a -c script passes through can expand the variable.
  const expands =
    !isEscaped(`${textBefore}$`, textBefore.length) &&
    shellContextAt(textBefore).expands;
  const nested = nestedWord(textBefore, "");

  return (
    expands ||
    (nested?.envExpands === true && variable.startsWith("${")) ||
    (nested?.isScript === true &&
      reachesCommand(variable, kind, nested.textBefore))
  );
}

/**
 * Reads the path after each tagged variable in the passages. A position in
 * executed reads as shell when its passage is code.
 */
function passagePaths(
  passages: Passage[],
  executed = new Set<number>(),
): ReadPaths {
  const paths: ReadPaths = new Map();

  for (const { text, kind: passageKind } of passages) {
    for (const match of text.matchAll(TAGGED_VARIABLE)) {
      const position = Number(match[1]);
      const kind =
        passageKind === "code" && executed.has(position)
          ? "shell"
          : passageKind;
      // A shell reads a quote across lines, so it reads from the block start.
      const start =
        kind === "shell" || kind === "hook"
          ? 0
          : logicalLineStart(text, match.index);
      const before = text.slice(start, match.index).replaceAll(TAG, "");

      paths.set(position, [
        ...(paths.get(position) ?? []),
        {
          kind,
          named: reachesCommand(match[2] ?? "", kind, before)
            ? PATH_READERS[kind](
                before,
                text.slice(match.index + match[0].length).replaceAll(TAG, ""),
              )
            : undefined,
        },
      ]);
    }
  }

  return paths;
}

/** Each occurrence that names a path, with the line it sits on. */
function namedVariablePaths(
  source: string,
  occurrences: RegExpExecArray[],
  read: (occurrence: RegExpExecArray, position: number) => Reading[],
): VariablePath[] {
  return occurrences.flatMap((occurrence, position) => {
    const variable = occurrence[1] ?? occurrence[2];

    if (!isPathVariable(variable)) {
      return [];
    }

    const line = lineAt(source, occurrence.index);
    const distinct = new Map<string, VariablePath>();

    for (const { named, kind } of read(occurrence, position)) {
      const key = `${kind}\n${named?.path}\n${named?.knownPath}`;

      if (named !== undefined && !distinct.has(key)) {
        distinct.set(key, { variable, ...named, line, kind });
      }
    }

    return [...distinct.values()];
  });
}

/**
 * Collects each ${CLAUDE_PLUGIN_ROOT} and ${CLAUDE_SKILL_DIR} path, with
 * its line. Claude Code substitutes the variables anywhere in the file,
 * code included, so every one counts.
 *
 * The path is read as a Markdown parser reads the text around it, so
 * emphasis, escapes and code span backticks never join it. Code reads as
 * a shell reads it, and frontmatter values as YAML decodes them. Each
 * variable is tagged with its index first, which maps what the parsers
 * report back to the source. Text they drop (an unused link definition,
 * frontmatter that does not parse) is read as written.
 */
export function variablePaths(markdown: string): VariablePath[] {
  const source = withFrontmatterEscapesSpelledOut(markdown);
  const frontmatterEnd = FRONTMATTER.exec(source)?.[0].length ?? 0;
  // A bare variable reaches only a hook command, which the frontmatter holds.
  const occurrences = [...source.matchAll(PATH_VARIABLE)].filter(
    (occurrence) =>
      occurrence[1] !== undefined || occurrence.index < frontmatterEnd,
  );

  if (occurrences.length === 0) {
    return [];
  }

  const tagged = withTags(source, occurrences);
  const body = tagged.replace(FRONTMATTER, "");
  const { text, chunks } = parsedText(body);
  const executed = new Set(
    [...body.matchAll(EXECUTED_BLOCK), ...body.matchAll(EXECUTED_SPAN)].flatMap(
      ([span]) =>
        [...span.matchAll(TAGGED_VARIABLE)].map((match) => Number(match[1])),
    ),
  );
  const frontmatter = frontmatterPassages(FRONTMATTER.exec(tagged)?.[1]);
  const paths = passagePaths(
    [{ text, kind: "text" }, ...chunks, ...(frontmatter ?? [])],
    executed,
  );

  return namedVariablePaths(source, occurrences, (occurrence, position) => {
    const readings = paths.get(position);

    // YAML drops a comment, so a variable in one names nothing, and a bare
    // variable outside a hook command never expands.
    if (
      readings !== undefined ||
      occurrence[1] === undefined ||
      (frontmatter !== undefined && occurrence.index < frontmatterEnd)
    ) {
      return readings ?? [];
    }

    return [
      unparsedPath(
        source.slice(
          source.lastIndexOf(
            "\n",
            source.lastIndexOf("\n", occurrence.index) - 1,
          ) + 1,
          occurrence.index,
        ),
        source.slice(occurrence.index + occurrence[0].length),
      ),
    ];
  });
}

/** A YAML hex escape of a printable ASCII character. */
const YAML_HEX_ESCAPE = /\\(?:x|u00|U000000)([2-7][\da-f])/gi;

/**
 * The hex escapes that fall inside a variable's spelling once every escape
 * is written out. Only these can hide a variable, so only these are tried.
 */
function escapesInVariables(yaml: string): RegExpExecArray[] {
  const escapes = [...yaml.matchAll(YAML_HEX_ESCAPE)];
  const writtenAt: number[] = [];
  let written = "";
  let consumed = 0;

  for (const { index, 0: escape, 1: hex = "" } of escapes) {
    written += yaml.slice(consumed, index);
    writtenAt.push(written.length);
    written += String.fromCodePoint(Number.parseInt(hex, 16));
    consumed = index + escape.length;
  }

  const variables = [
    ...`${written}${yaml.slice(consumed)}`.matchAll(PATH_VARIABLE),
  ].map(({ index, 0: variable }) => ({
    start: index,
    end: index + variable.length,
  }));

  // Escapes and variables both run in source order, so one walk pairs them.
  let variable = 0;

  return escapes.filter((_escape, position) => {
    const at = writtenAt[position] ?? -1;

    while ((variables[variable]?.end ?? Infinity) <= at) {
      variable++;
    }

    return at >= (variables[variable]?.start ?? Infinity);
  });
}

/** What YAML text decodes to, or undefined when it does not parse. */
function yamlMeaning(yaml: string): { value: unknown } | undefined {
  try {
    return { value: Bun.YAML.parse(yaml) };
  } catch {
    return undefined;
  }
}

/**
 * Markdown whose frontmatter has each hex escape of a printable ASCII
 * character written out where YAML decodes it, so a variable spelled
 * \x24{...} is found where it sits. An escape stays where writing it out
 * changes what the YAML means, as in a plain scalar, which YAML reads as
 * written. Each line keeps its number.
 */
function withFrontmatterEscapesSpelledOut(markdown: string): string {
  const yaml = FRONTMATTER.exec(markdown)?.[1];

  if (yaml === undefined) {
    return markdown;
  }

  const candidates = escapesInVariables(yaml);
  const meaning = candidates.length === 0 ? undefined : yamlMeaning(yaml);

  if (meaning === undefined) {
    return markdown;
  }

  const spelled = candidates.reduceRight(
    (text, { index, 0: escape, 1: hex = "" }) => {
      const char = String.fromCodePoint(Number.parseInt(hex, 16));
      const written = `${text.slice(0, index)}${char}${text.slice(index + escape.length)}`;
      const writtenMeaning = yamlMeaning(written);

      return writtenMeaning !== undefined &&
        Bun.deepEquals(writtenMeaning.value, meaning.value)
        ? written
        : text;
    },
    yaml,
  );
  const start = markdown.indexOf("\n") + 1;

  return `${markdown.slice(0, start)}${spelled}${markdown.slice(start + yaml.length)}`;
}

/**
 * JSON text with each \u escape of a printable ASCII character written
 * out, so a variable spelled \u0024{...} is found where it sits. The JSON
 * means the same, and each line keeps its number.
 */
function withJsonEscapesSpelledOut(json: string): string {
  return json.replaceAll(
    /(?<!\\)((?:\\\\)*)\\u00([2-7][\da-f])/gi,
    (escape, backslashes: string, hex: string) => {
      const char = String.fromCodePoint(Number.parseInt(hex, 16));

      return char === '"' || char === "\\" ? escape : `${backslashes}${char}`;
    },
  );
}

/**
 * The strings a command hook runs. With args, the hook runs as exec form,
 * which passes the command and each argument as written. Without, a shell
 * reads the command.
 */
/**
 * Whether a hook runs its command in PowerShell, whose quoting differs from
 * a POSIX shell's. The checks leave such a command unread.
 */
function isPowerShellHook(hook: unknown): boolean {
  return isRecord(hook) && hook["shell"] === "powershell";
}

/** A PowerShell executable. */
const POWERSHELL_COMMAND = /(?:^|[\\/])(?:pwsh|powershell)(?:\.exe)?$/i;

/** A PowerShell option that takes the rest of the line as a script. */
const POWERSHELL_SCRIPT_OPTION = /^[-/](?:c|cwa|e|ec|com\w*|enc\w*)$/i;

/** The PowerShell option that runs a script file, whose own args follow it. */
const POWERSHELL_FILE_OPTION = /^[-/]f(?:i(?:le?)?)?$/i;

/**
 * The exec-form arguments PowerShell reads as a script, with quoting of
 * its own: each one after -Command, -EncodedCommand or their short forms.
 */
function powerShellScriptArgs(
  command: string,
  commandArgs: readonly unknown[],
): Set<unknown> {
  const words: unknown[] = [command, ...commandArgs];
  const { start } = commandStart(words);
  const startArgs = words.slice(start + 1);
  const fileOption = startArgs.findIndex((word) =>
    isWordLike(word, POWERSHELL_FILE_OPTION),
  );
  const scriptOption = startArgs
    .slice(0, fileOption === -1 ? undefined : fileOption)
    .findIndex((word) => isWordLike(word, POWERSHELL_SCRIPT_OPTION));

  return new Set(
    isWordLike(words[start], POWERSHELL_COMMAND) && scriptOption !== -1
      ? startArgs.slice(scriptOption + 1)
      : [],
  );
}

function commandHookPassages(hook: unknown): Passage[] {
  if (!isRecord(hook) || typeof hook["command"] !== "string") {
    return [];
  }

  const command = hook["command"];
  const args: unknown = hook["args"];

  if (!Array.isArray(args)) {
    return isPowerShellHook(hook) ? [] : [{ text: command, kind: "hook" }];
  }

  return execFormPassages(command, args);
}

/**
 * The strings of an exec-form command and its args, each with how to read
 * it. No shell reads them, so a glob in them is part of the file name
 * unless they hand a shell a script.
 */
function execFormPassages(
  command: string,
  args: readonly unknown[],
): Passage[] {
  const [, ...splitArgs] = withSplitStrings([command, ...args]);
  const script = execFormScript(command, splitArgs);
  const assignments = execFormAssignments(command, splitArgs);
  const powerShellScript = powerShellScriptArgs(command, splitArgs);

  return [
    command,
    ...splitArgs
      .filter((arg) => typeof arg === "string")
      .filter((arg) => !powerShellScript.has(arg)),
  ].flatMap((text, index): Passage[] => {
    if (index === 0) {
      return [{ text, kind: "literal" }];
    }

    if (text === script) {
      return [{ text, kind: "shell" }];
    }

    return [{ text, kind: assignments.has(text) ? "assignment" : "literal" }];
  });
}

/** The escapes env -S decodes outside single quotes. */
const SPLIT_STRING_ESCAPES = new Map([
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["v", "\v"],
  ["#", "#"],
  ["$", "$"],
  ['"', '"'],
  ["'", "'"],
  ["\\", "\\"],
]);

/**
 * The words with each command line env -S splits put in its place, as env
 * reads them. The flag goes too.
 */
function withSplitStrings(words: readonly unknown[]): unknown[] {
  const { start, commandLine } = commandStart(words);

  if (typeof commandLine !== "string") {
    return [...words];
  }

  // The command line is either the flag's word, as in -Scat, or the next.
  const rest = words.slice(start + (words[start] === commandLine ? 1 : 2));

  return withSplitStrings([
    ...words.slice(0, start),
    ...splitString(withoutSplitFlag(commandLine)).words,
    ...rest,
  ]);
}

/**
 * The words env -S splits a command line into, as GNU and BSD env split
 * it: quotes group a word, a backslash escapes, \_ is a space inside double
 * quotes and breaks the word outside them, \c ends the line, and a word
 * that starts with # starts a comment. env expands each ${NAME} outside
 * single quotes, so it starts with EXPANDED, unless Claude Code writes it
 * first. expandsAtEnd tells whether a ${NAME} would expand at the end.
 */
function splitString(text: string): {
  words: string[];
  expandsAtEnd: boolean;
} {
  const words: string[] = [];
  let word: string | undefined;
  let quote = "";
  let isEscapeOpen = false;

  for (let index = 0; index < text.length; index++) {
    const char = text.charAt(index);
    const next = text.charAt(index + 1);
    const escapesInQuote = char === "\\" && (next === "\\" || next === "'");

    if (quote === "'" && (char === "'" || escapesInQuote)) {
      quote = escapesInQuote ? quote : "";
      word = escapesInQuote ? `${word ?? ""}${next}` : word;
      index += escapesInQuote ? 1 : 0;
    } else if (quote === "'") {
      word = `${word ?? ""}${char}`;
    } else if (char === "\\" && next === "c") {
      break;
    } else if (char === "\\" && next === "_" && quote === "") {
      words.push(...(word === undefined ? [] : [word]));
      word = undefined;
      index++;
    } else if (char === "\\") {
      const escaped = next === "_" ? " " : SPLIT_STRING_ESCAPES.get(next);

      word = `${word ?? ""}${escaped ?? `\\${next}`}`;
      isEscapeOpen = next === "";
      index++;
    } else if (
      char === "$" &&
      next === "{" &&
      text.slice(index).search(EXEC_FORM_PLACEHOLDER) !== 0
    ) {
      word = `${word ?? ""}${EXPANDED}$`;
    } else if (quote === '"') {
      quote = char === '"' ? "" : quote;
      word = char === '"' ? word : `${word ?? ""}${char}`;
    } else if (/\s/.test(char)) {
      words.push(...(word === undefined ? [] : [word]));
      word = undefined;
    } else if (char === "#" && word === undefined) {
      break;
    } else if (char === "'" || char === '"') {
      quote = char;
      word ??= "";
    } else {
      word = `${word ?? ""}${char}`;
    }
  }

  return {
    words: [...words, ...(word === undefined ? [] : [word])],
    expandsAtEnd: quote !== "'" && !isEscapeOpen,
  };
}

/**
 * The exec-form arguments that env or sudo reads as NAME=value, between
 * the prefix and the command it runs.
 */
function execFormAssignments(
  command: string,
  commandArgs: readonly unknown[],
): Set<unknown> {
  const words: unknown[] = [command, ...commandArgs];
  const prefixes = words.slice(0, commandStart(words).start);
  const assigns = prefixes.some((word) => isWordLike(word, ASSIGNING_PREFIX));

  return new Set(
    assigns ? prefixes.filter((word) => isWordLike(word, ASSIGNMENT)) : [],
  );
}

/** A shell an exec-form hook can hand a script. */
const SHELL_COMMAND = /(?:^|\/)(?:ba|da|k|z)?sh$/;

function isWordLike(word: unknown, pattern: RegExp): word is string {
  return typeof word === "string" && pattern.test(word);
}

/**
 * The options of a command prefix that take a value: the short ones by
 * letter, and the long ones by name.
 */
const PREFIX_OPTIONS_WITH_VALUE = new Map([
  ["env", { letters: /[uCPS]/, names: /^--(?:unset|chdir|split-string)$/ }],
  ["exec", { letters: /a/, names: undefined }],
  [
    "sudo",
    { letters: /[CDghprTtUu]/, names: /^--(?:user|group|chdir|prompt)$/ },
  ],
  ["time", { letters: /[fo]/, names: undefined }],
]);

/** The env options whose value env splits into a command line of its own. */
const ENV_SPLIT_STRING = /^(?:-S|--split-string)$/;

/**
 * The command line env -S splits, without the flag when the text has it
 * attached, as in -Ssh or --split-string=sh.
 */
function withoutSplitFlag(text: string): string {
  const valued = text.startsWith("-")
    ? optionWithValue(text, "env")
    : undefined;

  return ENV_SPLIT_STRING.test(valued?.option ?? "")
    ? (valued?.attached ?? text)
    : text;
}

/**
 * The option in a word that takes a value, as the prefix reads it, and the
 * value written onto it. In a bundle such as -iu, the first option that
 * takes a value takes the rest of the word, or else the next word.
 */
function optionWithValue(
  word: string,
  prefix: string,
): { option: string; attached?: string } | undefined {
  const options = PREFIX_OPTIONS_WITH_VALUE.get(prefix);

  if (options === undefined) {
    return undefined;
  }

  if (word.startsWith("--")) {
    const [name = "", ...value] = word.split("=");

    if (!options.names?.test(name)) {
      return undefined;
    }

    return value.length === 0
      ? { option: name }
      : { option: name, attached: value.join("=") };
  }

  const at = word.slice(1).search(options.letters);
  const attached = word.slice(at + 2);

  if (at === -1) {
    return undefined;
  }

  return attached === ""
    ? { option: `-${word.charAt(at + 1)}` }
    : { option: `-${word.charAt(at + 1)}`, attached };
}

/**
 * Where the command after any prefixes such as env -u NAME starts, or the
 * command line an env -S hands on in its place.
 */
function commandStart(words: readonly unknown[]): {
  start: number;
  commandLine?: unknown;
} {
  let start = 0;
  let prefix = words[start];

  while (isWordLike(prefix, COMMAND_PREFIX)) {
    const name = prefix.replace(/^.*\//, "");
    let option = words[++start];

    while (isWordLike(option, /^-/)) {
      const valued = optionWithValue(option, name);

      // An attached command line, as in --split-string='...', reads with
      // its option, which reads as a plain word.
      if (name === "env" && ENV_SPLIT_STRING.test(valued?.option ?? "")) {
        return {
          start,
          commandLine:
            valued?.attached === undefined ? words[start + 1] : option,
        };
      }

      start += valued !== undefined && valued.attached === undefined ? 2 : 1;
      option = words[start];
    }

    prefix = option;
  }

  return { start };
}

/** A long shell option that takes the next argument as its value. */
const LONG_OPTION_WITH_VALUE = /^--(?:rcfile|init-file)$/;

/**
 * The script a command and its args hand a shell with -c, if they do: the
 * first operand, or the one after "--". The shell may follow prefixes such
 * as env, and any -c past its options is an argument of the script. The
 * words read as withSplitStrings gives them.
 */
function execFormScript(
  command: string,
  commandArgs: readonly unknown[],
): string | undefined {
  const words: unknown[] = [command, ...commandArgs];
  const [shell, ...args] = words.slice(commandStart(words).start);

  if (!isWordLike(shell, SHELL_COMMAND)) {
    return undefined;
  }

  let takesScript = false;

  for (let index = 0; index < args.length; index++) {
    const arg: unknown = args[index];

    if (typeof arg !== "string") {
      return undefined;
    }

    // The first operand, or the one after "--", is the script.
    if (arg === "--" || !/^[-+]/.test(arg)) {
      const script: unknown = arg === "--" ? args[index + 1] : arg;

      return takesScript && typeof script === "string" ? script : undefined;
    }

    if (arg.startsWith("--")) {
      index += LONG_OPTION_WITH_VALUE.test(arg) ? 1 : 0;
      continue;
    }

    // In a bundle such as -euo pipefail, each o or O takes the next value.
    takesScript ||= arg.startsWith("-") && arg.includes("c");
    index += arg.replaceAll(/[^oO]/g, "").length;
  }

  return undefined;
}

/**
 * The paths the command hooks in a hooks.json name through a variable,
 * read as a shell reads each command.
 */
export function hookCommandPaths(json: string): VariablePath[] {
  const source = withJsonEscapesSpelledOut(json);
  const occurrences = [...source.matchAll(PATH_VARIABLE)];
  let hooksFile: unknown;

  try {
    hooksFile = JSON.parse(withTags(source, occurrences));
  } catch {
    // hooksProblems reports a file that does not parse.
    return [];
  }

  const hooks = isRecord(hooksFile) ? hooksFile["hooks"] : undefined;
  const matchers: unknown[] = isRecord(hooks)
    ? Object.values(hooks).flat()
    : [];
  const commands = matchers
    .flatMap((matcher): unknown[] =>
      isRecord(matcher) && Array.isArray(matcher["hooks"])
        ? matcher["hooks"]
        : [],
    )
    .flatMap(commandHookPassages);
  const paths = passagePaths(commands);

  return namedVariablePaths(
    source,
    occurrences,
    (_occurrence, position) => paths.get(position) ?? [],
  );
}

/**
 * The strings of YAML frontmatter, each with how to read it, or undefined
 * when it does not parse (frontmatterProblems reports that). An allowed-tools
 * rule holds a command, so it reads as code, and a shell runs a hook's
 * command.
 */
function frontmatterPassages(
  frontmatter: string | undefined,
): Passage[] | undefined {
  if (frontmatter === undefined) {
    return [];
  }

  let fields: unknown;

  try {
    fields = Bun.YAML.parse(frontmatter);
  } catch {
    return undefined;
  }

  return isRecord(fields)
    ? Object.entries(fields).flatMap(([field, value]) =>
        yamlStrings(value, field, fields).flatMap(({ text, key, holder }) => {
          const hook =
            field === "hooks" && (key === "command" || key === "args")
              ? execFormHook(holder)
              : undefined;

          // An exec-form hook reads as a whole, once, from its command.
          if (hook !== undefined) {
            return key === "command"
              ? execFormPassages(hook.command, hook.args)
              : [];
          }

          const kind = frontmatterKind(field, key, holder);

          return kind === undefined ? [] : [{ text, kind }];
        }),
      )
    : yamlStrings(fields, "", undefined).map(({ text }) => ({
        text,
        kind: "text",
      }));
}

/** The command and args of an exec-form hook, which runs with no shell. */
function execFormHook(
  hook: unknown,
): { command: string; args: unknown[] } | undefined {
  const command = isRecord(hook) ? hook["command"] : undefined;
  const args: unknown = isRecord(hook) ? hook["args"] : undefined;

  return typeof command === "string" && Array.isArray(args)
    ? { command, args }
    : undefined;
}

function frontmatterKind(
  field: string,
  key: string,
  holder: unknown,
): PathKind | undefined {
  if (field === "allowed-tools") {
    return "code";
  }

  if (field !== "hooks" || key !== "command") {
    return "text";
  }

  return isPowerShellHook(holder) ? undefined : "hook";
}

/**
 * Whether each folder a path walks through from the folder stays inside the
 * root. The plugin root takes another name once installed, so a path that
 * leaves it and comes back no longer finds its way.
 */
function staysInside(root: string, folder: string, path: string): boolean {
  return pathSteps(folder, path).every((step) => isInside(root, step));
}

/**
 * The paths a command walks through on its way to a path, read from the
 * path alone, one per part of it.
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
  return COMPONENT_FILE.test(path)
    ? namedPathProblems(
        plugin,
        path,
        variablePaths(markdown).filter(({ variable }) =>
          substitutes(path, variable),
        ),
      )
    : [];
}

/** The same check for each command hook in a hooks.json. */
export function hookPathProblems(
  plugin: InstalledPlugin,
  path: string,
  json: string,
): PluginProblem[] {
  return namedPathProblems(
    plugin,
    path,
    hookCommandPaths(json).filter(
      ({ variable }) => variable === "CLAUDE_PLUGIN_ROOT",
    ),
  );
}

function namedPathProblems(
  plugin: InstalledPlugin,
  path: string,
  namedPaths: VariablePath[],
): PluginProblem[] {
  const { root } = plugin;
  const problems = namedPaths.flatMap(
    ({ variable, path: named, knownPath, line, kind }): PluginProblem[] => {
      const folder =
        variable === "CLAUDE_PLUGIN_ROOT" ? root : join(root, dirname(path));
      // A link resolves its destination before it opens, as a URL does.
      const resolved = join(folder, named);
      // Past a placeholder or variable, only the command knows where it goes.
      const steps = kind === "link" ? [resolved] : pathSteps(folder, knownPath);
      const problem = (message: string): PluginProblem[] => [
        { path, line, message: `names \${${variable}}${named}, ${message}` },
      ];

      if (
        !steps.every((step) => isInside(root, step)) ||
        (kind === "link" && !staysInside(root, folder, named))
      ) {
        return problem(VARIABLE_MESSAGES.outside);
      }

      if (!steps.every((step) => isInside(folder, step))) {
        const fromRoot = relative(root, resolved);

        return problem(
          `which is outside the skill's folder. Name a file elsewhere in the plugin from its root, as \${CLAUDE_PLUGIN_ROOT}${fromRoot === "" ? "" : `/${fromRoot}`}${named.endsWith("/") ? "/" : ""}.`,
        );
      }

      const fromFolder = relative(folder, resolved);
      const absent = openingProblem(
        plugin,
        folder,
        kind === "link"
          ? `${fromFolder}${namesFolder(named) ? "/" : ""}`
          : knownPath,
      );

      return absent === undefined ? [] : problem(VARIABLE_MESSAGES[absent]);
    },
  );

  // Two readings of one variable can find the same problem.
  return [
    ...new Map(
      problems.map((problem) => [
        `${problem.line}\n${problem.message}`,
        problem,
      ]),
    ).values(),
  ];
}

/**
 * Fleet plugins leave version out, so Claude Code takes each commit as a
 * new version and every merge to main reaches users. They keep skills,
 * agents and commands in the default folders, the ones these checks read.
 * A plugin.json and each marketplace entry follow both rules.
 */
function fleetPluginProblems(
  entry: Record<string, unknown>,
  subject = "",
): string[] {
  return [
    ...("version" in entry
      ? [
          `sets version${subject} to ${JSON.stringify(entry["version"])}. Remove it: fleet plugins leave version out, so each merge to main reaches users.`,
        ]
      : []),
    ...Object.entries(COMPONENT_HOMES)
      .filter(([key]) => key in entry)
      .map(
        ([key, home]) =>
          `sets ${key}${subject}. Remove it and keep ${key} in ${home}, the only one the fleet checks read.`,
      ),
  ];
}

export function manifestProblems(text: string): string[] {
  let manifest: unknown;

  try {
    manifest = JSON.parse(text);
  } catch {
    // validate-json.ts reports a file that does not parse.
    return [];
  }

  return isRecord(manifest) ? fleetPluginProblems(manifest) : [];
}

/** How a marketplace lists the plugin at its own root. */
const ROOT_SOURCE = /^\.\/?$/;

/**
 * Fleet checks read one plugin, at the repository root, so a marketplace
 * lists no local plugin elsewhere, and none that a command supplies.
 */
function sourceProblems(source: unknown, listed: string): string[] {
  if (isRecord(source) && source["source"] === "command") {
    return [
      `lists a command as the source of ${listed}. Fleet checks cannot read a plugin a command supplies, so list it by repository.`,
    ];
  }

  // Any other source object names a repository or package elsewhere.
  if (typeof source !== "string" || ROOT_SOURCE.test(source)) {
    return [];
  }

  return [
    `lists ${source} as the source of ${listed}. Fleet checks read the plugin at the repository root only, so move the plugin there or give it its own repository.`,
  ];
}

export function marketplaceProblems(text: string): string[] {
  let marketplace: unknown;

  try {
    marketplace = JSON.parse(text);
  } catch {
    // validate-json.ts reports a file that does not parse.
    return [];
  }

  if (!isRecord(marketplace) || !Array.isArray(marketplace["plugins"])) {
    return [];
  }

  return marketplace["plugins"].flatMap((plugin: unknown, index: number) => {
    if (!isRecord(plugin)) {
      return [];
    }

    const { name, source } = plugin;
    const listed = typeof name === "string" ? name : `plugins[${index}]`;

    return sourceProblems(source, listed).concat(
      fleetPluginProblems(plugin, ` for ${listed}`),
    );
  });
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
  // symbolicLinkProblems reports a link, so nothing is read through one.
  const filesToRead = (pathspec: string) =>
    filesGitWouldCommit(root, [pathspec]).filter(
      (path) => plugin.files.has(path) && !plugin.links.has(path),
    );
  const markdownPaths = filesToRead(":(icase)*.md");
  const hooksPaths = filesToRead("hooks/hooks.json");
  const manifestPaths = filesToRead(".claude-plugin/plugin.json");
  const marketplacePaths = filesToRead(".claude-plugin/marketplace.json");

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
    checked:
      markdownPaths.length +
      hooksPaths.length +
      manifestPaths.length +
      marketplacePaths.length,
    problems: [
      ...symbolicLinkProblems(plugin),
      ...markdownProblems.flat(),
      ...(await jsonProblems(hooksPaths, hooksProblems)),
      ...(
        await Promise.all(
          hooksPaths.map(async (path) =>
            hookPathProblems(
              plugin,
              path,
              await Bun.file(join(root, path)).text(),
            ),
          ),
        )
      ).flat(),
      ...(await jsonProblems(manifestPaths, manifestProblems)),
      ...(await jsonProblems(marketplacePaths, marketplaceProblems)),
    ],
  };
}

/**
 * Formats a problem as a GitHub workflow command, so the run attaches it
 * to its file, and to its line when it has one.
 */
export function annotation(problem: PluginProblem): string {
  return fileAnnotation("error", problem);
}

export async function main(root = process.cwd()): Promise<number> {
  const { checked, problems } = await validatePlugin(root);

  for (const problem of problems) {
    console.error(annotation(problem));
  }

  if (problems.length > 0) {
    return 1;
  }

  console.log(`checked ${checked} Markdown, hooks and manifest files`);

  return 0;
}

if (import.meta.main) {
  process.exit(await main(process.argv[2]));
}
