import { describe, expect, spyOn, test } from "bun:test";
import { mkdir, rm, symlink } from "node:fs/promises";
import { basename, join } from "node:path";

import { captureOutput, gitRepo } from "./test-support";
import {
  annotation,
  brokenLinkTargets,
  frontmatterProblems,
  hookCommandPaths,
  hookPathProblems,
  hooksProblems,
  symbolicLinkProblems,
  installedPlugin,
  linkProblems,
  linkTargets,
  main,
  manifestProblems,
  marketplaceProblems,
  validatePlugin,
  variablePathProblems,
  variablePaths,
} from "./validate-plugin";

const HUB = join(import.meta.dir, "..");

const SKILL_PATH = "skills/demo/SKILL.md";

function skill(frontmatter: string): string {
  return `---\n${frontmatter}\n---\n\n# Demo\n`;
}

describe("frontmatterProblems", () => {
  test("accepts a complete frontmatter", () => {
    expect(
      frontmatterProblems(
        SKILL_PATH,
        skill(
          [
            "name: demo",
            "description: >",
            "  Does one thing.",
            "  Use when it matters.",
            "user-invocable: true",
            "disable-model-invocation: false",
            "argument-hint: '[scope]'",
            "allowed-tools: Bash(git:*)",
          ].join("\n"),
        ),
      ),
    ).toEqual([]);
  });

  test("accepts allowed-tools as a list", () => {
    expect(
      frontmatterProblems(
        SKILL_PATH,
        skill("name: demo\ndescription: Does it.\nallowed-tools: [Read, Grep]"),
      ),
    ).toEqual([]);
  });

  test("names a missing frontmatter", () => {
    expect(frontmatterProblems(SKILL_PATH, "# Demo\n")).toEqual([
      "has no frontmatter. Start the file with a --- block that sets name and description.",
    ]);
  });

  test("names frontmatter that is not valid YAML", () => {
    const [problem] = frontmatterProblems(
      SKILL_PATH,
      skill("name: [unclosed\ndescription: x"),
    );

    expect(problem).toStartWith("has frontmatter that is not valid YAML (");
    expect(problem).toEndWith("Claude Code skips the skill without an error.");
  });

  test("names frontmatter that is not a mapping", () => {
    expect(frontmatterProblems(SKILL_PATH, skill("- a\n- b"))).toEqual([
      "has frontmatter that is not a YAML mapping of keys to values.",
    ]);
  });

  test.each<[string, string]>([
    [
      "name: other\ndescription: Does it.",
      'sets name to "other". Set it to "demo", the name of its directory.',
    ],
    [
      "description: Does it.",
      'sets name to undefined. Set it to "demo", the name of its directory.',
    ],
    [
      "name: demo",
      "has no description. Add one line that says what the skill does and when to use it.",
    ],
    [
      "name: demo\ndescription: '  '",
      "has no description. Add one line that says what the skill does and when to use it.",
    ],
    [
      "name: demo\ndescription: |\n  One.\n  Two.",
      "has a description that spans several lines once parsed. Write it as one paragraph (a folded > block or a single line).",
    ],
    [
      "name: demo\ndescription: Does it.\nuser-invocable: 'yes'",
      'sets user-invocable to "yes". Set it to true or false.',
    ],
    [
      "name: demo\ndescription: Does it.\ndisable-model-invocation: 1",
      "sets disable-model-invocation to 1. Set it to true or false.",
    ],
    [
      "name: demo\ndescription: Does it.\nargument-hint: [a, b]",
      'sets argument-hint to ["a","b"]. Set it to a string.',
    ],
    [
      "name: demo\ndescription: Does it.\nallowed-tools: {Bash: true}",
      "sets allowed-tools to a value that is neither a string nor a list of strings.",
    ],
  ])("flags %p", (frontmatter, problem) => {
    expect(frontmatterProblems(SKILL_PATH, skill(frontmatter))).toEqual([
      problem,
    ]);
  });
});

describe("hooksProblems", () => {
  test("accepts command hooks", () => {
    expect(
      hooksProblems(
        JSON.stringify({
          description: "Runs at session start.",
          hooks: {
            SessionStart: [
              { hooks: [{ type: "command", command: "true", timeout: 30 }] },
            ],
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [{ type: "command", command: "true" }],
              },
            ],
          },
        }),
      ),
    ).toEqual([]);
  });

  test("accepts hook modules", () => {
    expect(hooksProblems('{"modules": ["./register.ts"]}')).toEqual([]);
  });

  test.each<[string, string]>([
    ["{", "does not parse as JSON ("],
    ["[]", "is not a JSON object."],
    ["{}", 'sets neither "hooks" nor "modules".'],
    ['{"modules": "./register.ts"}', 'sets "modules" to something other'],
    ['{"hooks": []}', 'sets "hooks" to something other than an object.'],
    [
      '{"hooks": {"SessionStart": {}}}',
      "sets SessionStart to something other than a list.",
    ],
    [
      '{"hooks": {"SessionStart": ["x"]}}',
      "has a SessionStart entry that is not an object.",
    ],
    [
      '{"hooks": {"PreToolUse": [{"matcher": 1, "hooks": []}]}}',
      "has a PreToolUse matcher that is not a string.",
    ],
    [
      '{"hooks": {"SessionStart": [{}]}}',
      "has a SessionStart entry without a hooks list.",
    ],
    [
      '{"hooks": {"SessionStart": [{"hooks": [{}]}]}}',
      "has a SessionStart hook without a type.",
    ],
    [
      '{"hooks": {"SessionStart": [{"hooks": [{"type": "command"}]}]}}',
      "has a SessionStart command hook without a command string.",
    ],
    [
      '{"hooks": {"SessionStart": [{"hooks": [{"type": "command", "command": "x", "timeout": "30"}]}]}}',
      "has a SessionStart hook whose timeout is not a number of seconds.",
    ],
  ])("flags %p", (text, problem) => {
    const problems = hooksProblems(text);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toStartWith(problem);
  });
});

describe("brokenLinkTargets", () => {
  test("returns relative targets that point at no file", async () => {
    const root = await gitRepo({
      "README.md": "",
      "docs/guide.md": "",
      "docs/my file.md": "",
    });

    try {
      const markdown = [
        "[ok](guide.md) [ok](../README.md#usage) [ok](/README.md)",
        "[ok](my%20file.md) [ok](#local) [ok](https://example.com/x.md)",
        "[ok](mailto:books@example.com) ![ok](guide.md) [ok](guide&#46;md) [ok](guide\\.md)",
        "[missing](gone.md) ![missing](/img/logo.png) [missing](gone&#46;md)",
        "",
        "`[not a link](gone.md)`",
        "",
        "```",
        "[not a link](gone.md)",
        "```",
      ].join("\n");

      expect(
        brokenLinkTargets(installedPlugin(root), "docs/guide.md", markdown),
      ).toEqual([
        { target: "gone.md", line: 4, problem: "missing" },
        { target: "/img/logo.png", line: 4, problem: "missing" },
        { target: "gone&#46;md", line: 4, problem: "missing" },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("returns a target outside the plugin, even when the file exists there", async () => {
    const repository = await gitRepo({
      "plugin/skills/demo/SKILL.md": "",
      "plugin/references/guide.md": "",
      "shared/notes.md": "",
    });
    const root = join(repository, "plugin");

    try {
      const markdown = [
        "[in](../../references/guide.md) [out](../../../shared/notes.md)",
        "[out](/../shared/notes.md) [out](../../../shared/gone.md)",
        "[variable](${CLAUDE_PLUGIN_ROOT}/references/gone.md)",
        "[back in](../../../plugin/references/guide.md)",
      ].join("\n");

      expect(
        brokenLinkTargets(
          installedPlugin(root),
          "skills/demo/SKILL.md",
          markdown,
        ),
      ).toEqual([
        { target: "../../../shared/notes.md", line: 1, problem: "outside" },
        { target: "/../shared/notes.md", line: 2, problem: "outside" },
        { target: "../../../shared/gone.md", line: 2, problem: "outside" },
        {
          target: "../../../plugin/references/guide.md",
          line: 4,
          problem: "outside",
        },
      ]);
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  test("checks a variable link where Claude Code does not substitute the variable", async () => {
    const root = await gitRepo({
      "README.md": "",
      "agents/reviewer.md": "",
      "skills/demo/SKILL.md": "",
    });
    const markdown =
      "[root](${CLAUDE_PLUGIN_ROOT}/gone.md) [skill](${CLAUDE_SKILL_DIR}/gone.md) [sibling](${CLAUDE_PLUGIN_ROOT}-old/README.md) [top](${CLAUDE_PLUGIN_ROOT}#top) [escaped](\\${CLAUDE_PLUGIN_ROOT}/gone.md) [entity](&#36;{CLAUDE_PLUGIN_ROOT}/gone.md) [query](&#36;{CLAUDE_PLUGIN_ROOT}/gone.md?q=${CLAUDE_PLUGIN_ROOT})";

    try {
      const plugin = installedPlugin(root);
      const targetsIn = (path: string) =>
        brokenLinkTargets(plugin, path, markdown).map(({ target }) => target);

      expect(targetsIn("README.md")).toEqual([
        "${CLAUDE_PLUGIN_ROOT}/gone.md",
        "${CLAUDE_SKILL_DIR}/gone.md",
        "${CLAUDE_PLUGIN_ROOT}-old/README.md",
        "${CLAUDE_PLUGIN_ROOT}#top",
        "\\${CLAUDE_PLUGIN_ROOT}/gone.md",
        "&#36;{CLAUDE_PLUGIN_ROOT}/gone.md",
        "&#36;{CLAUDE_PLUGIN_ROOT}/gone.md?q=${CLAUDE_PLUGIN_ROOT}",
      ]);
      expect(targetsIn("agents/reviewer.md")).toEqual([
        "${CLAUDE_SKILL_DIR}/gone.md",
        "${CLAUDE_PLUGIN_ROOT}-old/README.md",
        "&#36;{CLAUDE_PLUGIN_ROOT}/gone.md",
        "&#36;{CLAUDE_PLUGIN_ROOT}/gone.md?q=${CLAUDE_PLUGIN_ROOT}",
      ]);
      expect(targetsIn("skills/demo/SKILL.md")).toEqual([
        "${CLAUDE_PLUGIN_ROOT}-old/README.md",
        "&#36;{CLAUDE_PLUGIN_ROOT}/gone.md",
        "&#36;{CLAUDE_PLUGIN_ROOT}/gone.md?q=${CLAUDE_PLUGIN_ROOT}",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("linkProblems", () => {
  test("says why each broken link does not open", async () => {
    const root = await gitRepo({ "README.md": "" });

    try {
      expect(
        linkProblems(
          installedPlugin(root),
          "README.md",
          "[gone](gone.md)\n\n[out](../x.md)\n\n[through a file](README.md/gone.md) [as a folder](README.md/.)\n",
        ),
      ).toEqual([
        {
          path: "README.md",
          line: 1,
          message:
            "links to gone.md, which does not exist. Fix the path or remove the link.",
        },
        {
          path: "README.md",
          line: 3,
          message:
            "links to ../x.md, which is outside the plugin. An installed plugin holds only the files under its root, so move the file in or link to its URL.",
        },
        {
          path: "README.md",
          line: 5,
          message:
            "links to README.md/gone.md, which does not exist. Fix the path or remove the link.",
        },
        {
          path: "README.md",
          line: 5,
          message:
            "links to README.md/., which does not exist. Fix the path or remove the link.",
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("names a file git leaves out of the plugin", async () => {
    const root = await gitRepo({
      ".gitignore": "notes.local.md\n",
      "README.md": "",
      "notes.local.md": "",
    });

    try {
      expect(
        linkProblems(
          installedPlugin(root),
          "README.md",
          "[notes](notes.local.md)",
        ),
      ).toEqual([
        {
          path: "README.md",
          line: 1,
          message:
            "links to notes.local.md, which git leaves out of the plugin. Commit the file, fix the path or remove the link.",
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("reports each symbolic link once, and checks no path past it", async () => {
    const repository = await gitRepo({
      "plugin/.gitignore": "*.local.md\n",
      "plugin/references/guide.md": "",
      "shared/notes.md": "",
    });
    const root = join(repository, "plugin");

    await symlink("references", join(root, "docs"));
    await symlink("../shared/notes.md", join(root, "shared.md"));
    await symlink("references/guide.md", join(root, "guide.local.md"));
    await symlink("gone.md", join(root, "dangling.md"));

    try {
      const plugin = installedPlugin(root);
      const message =
        "is a symbolic link. Fleet plugins ship plain files, so replace it with the file or folder it points to.";

      expect(symbolicLinkProblems(plugin)).toEqual([
        { path: "dangling.md", message },
        { path: "docs", message },
        { path: "shared.md", message },
      ]);
      expect(
        linkProblems(
          plugin,
          "README.md",
          "[guide](docs/guide.md) [shared](shared.md) [alias](guide.local.md)",
        ),
      ).toEqual([
        {
          path: "README.md",
          line: 1,
          message:
            "links to guide.local.md, which git leaves out of the plugin. Commit the file, fix the path or remove the link.",
        },
      ]);
      expect(
        variablePathProblems(
          plugin,
          "commands/release.md",
          "Read ${CLAUDE_PLUGIN_ROOT}/docs/guide.md.",
        ),
      ).toEqual([]);
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });
});

describe("variablePaths", () => {
  test("reads a path inside a $'...' string with its escapes decoded", () => {
    expect(
      variablePaths(
        ["```bash", "cat $'${CLAUDE_PLUGIN_ROOT}/README\\x2emd'", "```"].join(
          "\n",
        ),
      ).map(({ path }) => path),
    ).toEqual(["/README.md"]);
  });

  test("reads a PATH-style assignment in inline code as a list of folders", () => {
    expect(
      variablePaths(
        'Run `PATH="${CLAUDE_PLUGIN_ROOT}/scripts:/usr/bin" my-tool` or `if export PATH="${CLAUDE_PLUGIN_ROOT}/if-bin:/usr/bin"; then :; fi`, not `export NOTE="Set PATH=${CLAUDE_PLUGIN_ROOT}/README.md"`.',
      ).map(({ path, kind }) => ({ path, kind })),
    ).toEqual([
      { path: "/scripts/", kind: "code" },
      { path: "/if-bin/", kind: "code" },
      { path: "/README.md", kind: "code" },
    ]);
  });

  test("tries only the frontmatter escapes inside a variable's spelling", () => {
    const escapes = String.raw`\x41`.repeat(20_000);
    const hint = "argument-hint: ${CLAUDE_PLUGIN_ROOT}/x.md";
    const parse = spyOn(Bun.YAML, "parse");
    const reading = (...fields: string[]) => {
      parse.mockClear();

      const paths = variablePaths(
        ["---", ...fields, "---", "Body"].join("\n"),
      ).map(({ path }) => path);

      return { paths, parses: parse.mock.calls.length };
    };
    const escaped = `description: "${escapes}"`;
    const plain = 'description: "A"';

    try {
      expect(reading(escaped)).toEqual({ ...reading(plain), paths: [] });
      expect(reading(escaped, hint)).toEqual({
        ...reading(plain, hint),
        paths: ["/x.md"],
      });
      expect(reading(hint, escaped)).toEqual({
        ...reading(hint, plain),
        paths: ["/x.md"],
      });
    } finally {
      parse.mockRestore();
    }
  });

  test("reads each path as a Markdown parser reads the text around it", () => {
    const markdown = [
      "---",
      "name: demo",
      'allowed-tools: Bash("${CLAUDE_SKILL_DIR}/scripts/run.sh" *)',
      "---",
      "",
      "Read **${CLAUDE_PLUGIN_ROOT}/references/bold.md**.",
      "Then ${CLAUDE_PLUGIN_ROOT}/references/snake\\_case.md, and `bun ${CLAUDE_PLUGIN_ROOT}/scripts/span.ts`now.",
      "See [the guide](${CLAUDE_PLUGIN_ROOT}/references/my%20guide.md) and ![a logo](<${CLAUDE_SKILL_DIR}/a logo.png>), [not](https://example.com/?file=${CLAUDE_PLUGIN_ROOT}/a.json).",
      "",
      "- ${CLAUDE_SKILL_DIR}/item.md",
      "  - ${CLAUDE_SKILL_DIR}/nested.md",
      "",
      "```bash",
      "bun ${CLAUDE_PLUGIN_ROOT}/scripts/block.ts --flag",
      "```",
      "",
      "<!-- ${CLAUDE_PLUGIN_ROOT}/notes/comment.md -->",
      "",
      "[unused]: ${CLAUDE_PLUGIN_ROOT}/references/unused.md",
      "[query]: https://example.com/?q=${CLAUDE_PLUGIN_ROOT}/example",
      "[angle]: <${CLAUDE_PLUGIN_ROOT}/references/my%20guide.md> 'Title'",
      "[next]:",
      "  https://example.com/?q=${CLAUDE_PLUGIN_ROOT}/example",
      "[down]:",
      "  ${CLAUDE_PLUGIN_ROOT}/references/down.md",
    ].join("\n");

    expect(
      variablePaths(markdown).map(({ variable, path, line, kind }) => ({
        variable,
        path,
        line,
        kind,
      })),
    ).toEqual([
      {
        variable: "CLAUDE_SKILL_DIR",
        path: "/scripts/run.sh",
        line: 3,
        kind: "code",
      },
      {
        variable: "CLAUDE_PLUGIN_ROOT",
        path: "/references/bold.md",
        line: 6,
        kind: "text",
      },
      {
        variable: "CLAUDE_PLUGIN_ROOT",
        path: "/references/snake_case.md",
        line: 7,
        kind: "text",
      },
      {
        variable: "CLAUDE_PLUGIN_ROOT",
        path: "/scripts/span.ts",
        line: 7,
        kind: "code",
      },
      {
        variable: "CLAUDE_PLUGIN_ROOT",
        path: "/references/my guide.md",
        line: 8,
        kind: "link",
      },
      {
        variable: "CLAUDE_SKILL_DIR",
        path: "/a logo.png",
        line: 8,
        kind: "link",
      },
      {
        variable: "CLAUDE_SKILL_DIR",
        path: "/item.md",
        line: 10,
        kind: "text",
      },
      {
        variable: "CLAUDE_SKILL_DIR",
        path: "/nested.md",
        line: 11,
        kind: "text",
      },
      {
        variable: "CLAUDE_PLUGIN_ROOT",
        path: "/scripts/block.ts",
        line: 14,
        kind: "shell",
      },
      {
        variable: "CLAUDE_PLUGIN_ROOT",
        path: "/notes/comment.md",
        line: 17,
        kind: "text",
      },
      {
        variable: "CLAUDE_PLUGIN_ROOT",
        path: "/references/unused.md",
        line: 19,
        kind: "link",
      },
      {
        variable: "CLAUDE_PLUGIN_ROOT",
        path: "/references/my guide.md",
        line: 21,
        kind: "link",
      },
      {
        variable: "CLAUDE_PLUGIN_ROOT",
        path: "/references/down.md",
        line: 25,
        kind: "link",
      },
    ]);
  });

  test("ends a path at the end of a sentence, a quote or a tag, and keeps a placeholder", () => {
    const markdown = [
      "Read ${CLAUDE_PLUGIN_ROOT}/references/guide.md. Then ${CLAUDE_SKILL_DIR}/../..",
      'Run "${CLAUDE_SKILL_DIR}/scripts/run.sh" <file>, then ${CLAUDE_SKILL_DIR}/../<name>/SKILL.md.',
      "Or <b>${CLAUDE_PLUGIN_ROOT}/inline.md</b>, and ${CLAUDE_PLUGIN_ROOT}/references/*.md (all).",
      "No path: ${CLAUDE_PLUGIN_ROOT} alone, or `${CLAUDE_SKILL_DIR}`.",
    ].join("\n");

    expect(
      variablePaths(markdown).map(({ path, line }) => ({ path, line })),
    ).toEqual([
      { path: "/references/guide.md", line: 1 },
      { path: "/../..", line: 1 },
      { path: "/scripts/run.sh", line: 2 },
      { path: "/../<name>/SKILL.md", line: 2 },
      { path: "/inline.md", line: 3 },
      { path: "/references/*.md", line: 3 },
    ]);
  });

  test("reads a quoted path to its closing quote, spaces included", () => {
    const markdown = [
      "---",
      "allowed-tools: Bash('${CLAUDE_SKILL_DIR}/scripts/render chart.sh' *)",
      "---",
      "",
      'Run `"${CLAUDE_SKILL_DIR}/scripts/render chart.sh" <csv>`, or',
      '`"${CLAUDE_PLUGIN_ROOT}"/scripts/format.sh` with the variable quoted on its own.',
      'A quote that never closes: "${CLAUDE_PLUGIN_ROOT}/references/guide.md is read to the space.',
    ].join("\n");

    expect(
      variablePaths(markdown).map(({ path, line }) => ({ path, line })),
    ).toEqual([
      { path: "/scripts/render chart.sh", line: 2 },
      { path: "/scripts/render chart.sh", line: 5 },
      { path: "/scripts/format.sh", line: 6 },
      { path: "/references/guide.md", line: 7 },
    ]);
  });

  test("reads code as a shell reads it", () => {
    const markdown = [
      "```bash",
      '"${CLAUDE_PLUGIN_ROOT}/scripts"/run.sh',
      "bun ${CLAUDE_PLUGIN_ROOT}/scripts/render\\ chart.ts --out=chart.svg",
      'cat "${CLAUDE_PLUGIN_ROOT}/notes/\\"draft\\".md" ${CLAUDE_PLUGIN_ROOT}/\'my notes\'.md && ls',
      "python3 -c 'open(\"${CLAUDE_PLUGIN_ROOT}/data.json\")'",
      "# Don't run ${CLAUDE_PLUGIN_ROOT}/scripts/check.sh's twin.",
      'tool "--config=${CLAUDE_PLUGIN_ROOT}/my config.json"',
      "cat ${CLAUDE_PLUGIN_ROOT}/docs/report,final.md ${CLAUDE_PLUGIN_ROOT}/docs/\\",
      "next.md",
      'echo "$( (true); cat ${CLAUDE_PLUGIN_ROOT}/group.md )"',
      'config="${CONFIG:-${CLAUDE_PLUGIN_ROOT}/default.json}"',
      'cat "${CONFIG:-${CLAUDE_PLUGIN_ROOT}/my config.json}"',
      'jq "{}" "${CONFIG:-${CLAUDE_PLUGIN_ROOT}/package.json}"',
      'cat "${DIR:-${CLAUDE_PLUGIN_ROOT}/scripts}/run.sh"',
      'echo "`cat ${CLAUDE_PLUGIN_ROOT}/quoted.md`"',
      'cat "${CLAUDE_PLUGIN_ROOT}/missing.md"<README.md>/dev/null',
      'cat "\\',
      '${CLAUDE_PLUGIN_ROOT}/notes/my file.md"',
      "```",
      "```",
      "${CLAUDE_PLUGIN_ROOT}/scripts/check.ts:12, then",
      'cat ""${CLAUDE_PLUGIN_ROOT}/README.md "other"',
      'echo "$(cat "${CLAUDE_PLUGIN_ROOT}/notes.md")"',
      "```",
    ].join("\n");

    expect(
      variablePaths(markdown).map(({ path, line }) => ({ path, line })),
    ).toEqual([
      { path: "/scripts/run.sh", line: 2 },
      { path: "/scripts/render chart.ts", line: 3 },
      { path: '/notes/"draft".md', line: 4 },
      { path: "/my notes.md", line: 4 },
      { path: "/data.json", line: 5 },
      { path: "/scripts/check.sh", line: 6 },
      { path: "/my config.json", line: 7 },
      { path: "/docs/report,final.md", line: 8 },
      { path: "/docs/next.md", line: 8 },
      { path: "/group.md", line: 10 },
      { path: "/default.json", line: 11 },
      { path: "/my config.json", line: 12 },
      { path: "/package.json", line: 13 },
      { path: "/scripts/run.sh", line: 14 },
      { path: "/quoted.md", line: 15 },
      { path: "/missing.md", line: 16 },
      { path: "/notes/my file.md", line: 18 },
      { path: "/scripts/check.ts", line: 21 },
      { path: "/README.md", line: 22 },
      { path: "/notes.md", line: 23 },
    ]);
  });

  test("reads a shell block across lines, a heredoc body as prose", () => {
    const markdown = [
      "```bash",
      'cat "first',
      '${CLAUDE_PLUGIN_ROOT}/docs/user guide.md"',
      'cat "${PRIMARY:-${SECONDARY:-${CLAUDE_PLUGIN_ROOT}/README.md}}"',
      "cat <<'EOF'",
      "It's in ${CLAUDE_PLUGIN_ROOT}/notes/body.md.",
      "EOF",
      "cat ${CLAUDE_PLUGIN_ROOT}/after.md 'x'",
      'cat <<-"END" | sort',
      "\tdon't",
      "\tEND",
      "cat ${CLAUDE_PLUGIN_ROOT}/later\\ file.md",
      'read -r topic <<< "$INPUT"',
      "cat ${CLAUDE_PLUGIN_ROOT}/READ\\ME.md",
      'cat "${CONFIG:-"${CLAUDE_PLUGIN_ROOT}/docs/my guide.md"}"',
      "(( mask << 1 )) && echo $((1 << 2))",
      "cat ${CLAUDE_PLUGIN_ROOT}/docs/User\\ Guide.md",
      "x=$(cat a # Read ${CLAUDE_PLUGIN_ROOT}/notes/in.md.",
      ")",
      'cat ${REPORT:-${CLAUDE_PLUGIN_ROOT}/"report-{draft}.md"}',
      "true;# See ${CLAUDE_PLUGIN_ROOT}/notes/semi.md.",
      'x="$(case "$1" in a) cat ${CLAUDE_PLUGIN_ROOT}/case.md;; esac)"',
      'x="$(case "$(uname -s)" in Darwin) cat ${CLAUDE_PLUGIN_ROOT}/uname.md;; esac)"',
      'diff old\\ #draft.md "${CLAUDE_PLUGIN_ROOT}/fleet"/hash.md',
      "cat <<-EOF",
      "  EOF",
      "It's ${CLAUDE_PLUGIN_ROOT}/notes/still.md.",
      "EOF",
      'bash -c "cat \\"${CLAUDE_PLUGIN_ROOT}/notes/nested.md\\""',
      "# A comment ends at its line, a backslash included \\",
      "cat ${CLAUDE_PLUGIN_ROOT}/notes/after-comment.md,old",
      "echo joined \\",
      "# so this is a comment: ${CLAUDE_PLUGIN_ROOT}/notes/joined.md,old",
      'cat <<E"OF"',
      "EOF",
      "cat ${CLAUDE_PLUGIN_ROOT}/after-mixed.md,old",
      "cat <<EOF",
      'Version: $(cat "${CLAUDE_PLUGIN_ROOT}/notes/sub,dir.md")',
      "EOF",
      "cat <<-EOF",
      "    EOF",
      "It's ${CLAUDE_PLUGIN_ROOT}/notes/four.md,",
      "\tEOF",
      "cat '${CLAUDE_PLUGIN_ROOT}/notes/single\\",
      "kept.md'",
      'cat "${CLAUDE_PLUGIN_ROOT}/notes/double\\',
      'joined.md"',
      'PATH="${CLAUDE_PLUGIN_ROOT}/bin:/usr/bin" tool',
      "export PATH=$HOME/x:${CLAUDE_PLUGIN_ROOT}/sbin:$PATH",
      'export PATH="${CLAUDE_PLUGIN_ROOT}/my tools:$PATH"',
      "cat <<EOF",
      "text \\",
      "EOF",
      "It's ${CLAUDE_PLUGIN_ROOT}/notes/continued.md.",
      "EOF",
      'echo "`cat \\"${CLAUDE_PLUGIN_ROOT}/notes/tick file.md\\"`"',
      "cat <<'EOF'",
      "text \\",
      "EOF",
      "cat ${CLAUDE_PLUGIN_ROOT}/after-quoted.md,old",
      "bash -c 'wc -c ${CLAUDE_PLUGIN_ROOT}/notes/nested-c.md && true'",
      'env DEBUG=1 bash -lc "cat \\"${CLAUDE_PLUGIN_ROOT}/notes/env file.md\\" | wc"',
      "env DEBUG=1 sh -c 'wc -c ${CLAUDE_PLUGIN_ROOT}/notes/prefixed.md && true'",
      'PATH="/opt/My Tools:${CLAUDE_PLUGIN_ROOT}/later-bin:$PATH"',
      "CLASSPATH=${CLAUDE_PLUGIN_ROOT}/lib/tool.jar:. java Main",
      "PATH=/usr/bin:\\",
      '"${CLAUDE_PLUGIN_ROOT}/notes/README.md:$PATH" env',
      "cat <<EOF",
      "See ${CLAUDE_PLUGIN_ROOT}/notes/READ\\",
      "ME.md",
      "EOF",
      'export PATH="${CLAUDE_PLUGIN_ROOT}/opt-bin${PATH:+:$PATH}"',
      'PATH+=":${CLAUDE_PLUGIN_ROOT}/appended:/usr/bin"',
      'export PATH="${CLAUDE_PLUGIN_ROOT}/quoted-sep${PATH:+":$PATH"}"',
      'echo "Set PATH=${CLAUDE_PLUGIN_ROOT}/notes/README.md"',
      'CDPATH="${CLAUDE_PLUGIN_ROOT}/cd-folder"',
      "env PATH=/usr/bin:${CLAUDE_PLUGIN_ROOT}/env-bin make",
      'env -u HOME PATH="${CLAUDE_PLUGIN_ROOT}/unset-bin:/usr/bin" make',
      'env "PATH=${CLAUDE_PLUGIN_ROOT}/quoted-env-bin:$PATH" make',
      "sudo 'PATH=${CLAUDE_PLUGIN_ROOT}/quoted-sudo-bin' make",
      "export 'PATH=${CLAUDE_PLUGIN_ROOT}/quoted-export-bin'",
      '"PATH=${CLAUDE_PLUGIN_ROOT}/notes/lone.md" ls',
      `sh -c 'cat "'"\${CLAUDE_PLUGIN_ROOT}"'/notes/spliced.md"'`,
      'cat "${FILE:-"${CLAUDE_PLUGIN_ROOT}/notes/default.md"}" "another.md"',
      'cat "${FILE:-${CLAUDE_PLUGIN_ROOT}/notes/plain-default.md}" "another.md"',
      "```",
      "```console",
      "$ echo 'start'",
      "It's ready",
      "Found ${CLAUDE_PLUGIN_ROOT}/notes/found.md.",
      "me@box:~$ cat ${CLAUDE_PLUGIN_ROOT}/notes/prompted.md,old",
      "50% ${CLAUDE_PLUGIN_ROOT}/notes/pct.md,",
      "$ wc -l ${CLAUDE_PLUGIN_ROOT}/scripts/run.sh && echo 'done'",
      "me@box:~/repo$ cat ${CLAUDE_PLUGIN_ROOT}/notes/my\\ guide.md",
      "```",
    ].join("\n");

    expect(
      variablePaths(markdown).map(({ path, line }) => ({ path, line })),
    ).toEqual([
      { path: "/docs/user guide.md", line: 3 },
      { path: "/README.md", line: 4 },
      { path: "/notes/body.md", line: 6 },
      { path: "/after.md", line: 8 },
      { path: "/later file.md", line: 12 },
      { path: "/README.md", line: 14 },
      { path: "/docs/my guide.md", line: 15 },
      { path: "/docs/User Guide.md", line: 17 },
      { path: "/notes/in.md", line: 18 },
      { path: "/report-{draft}.md", line: 20 },
      { path: "/notes/semi.md", line: 21 },
      { path: "/case.md", line: 22 },
      { path: "/uname.md", line: 23 },
      { path: "/fleet/hash.md", line: 24 },
      { path: "/notes/still.md", line: 27 },
      { path: "/notes/nested.md", line: 29 },
      { path: "/notes/after-comment.md,old", line: 31 },
      { path: "/notes/joined.md", line: 33 },
      { path: "/after-mixed.md,old", line: 36 },
      { path: "/notes/sub,dir.md", line: 38 },
      { path: "/notes/four.md", line: 42 },
      { path: "/notes/single", line: 44 },
      { path: "/notes/doublejoined.md", line: 46 },
      { path: "/bin/", line: 48 },
      { path: "/sbin/", line: 49 },
      { path: "/my tools/", line: 50 },
      { path: "/notes/continued.md", line: 54 },
      { path: "/notes/tick file.md", line: 56 },
      { path: "/after-quoted.md,old", line: 60 },
      { path: "/notes/nested-c.md", line: 61 },
      { path: "/notes/env file.md", line: 62 },
      { path: "/notes/prefixed.md", line: 63 },
      { path: "/later-bin/", line: 64 },
      { path: "/lib/tool.jar", line: 65 },
      { path: "/notes/README.md/", line: 67 },
      { path: "/notes/README.md", line: 69 },
      { path: "/opt-bin/", line: 72 },
      { path: "/appended/", line: 73 },
      { path: "/quoted-sep/", line: 74 },
      { path: "/notes/README.md", line: 75 },
      { path: "/cd-folder/", line: 76 },
      { path: "/env-bin/", line: 77 },
      { path: "/unset-bin/", line: 78 },
      { path: "/quoted-env-bin/", line: 79 },
      { path: "/quoted-sudo-bin/", line: 80 },
      { path: "/quoted-export-bin/", line: 81 },
      { path: "/notes/lone.md", line: 82 },
      { path: "/notes/spliced.md", line: 83 },
      { path: "/notes/default.md", line: 84 },
      { path: "/notes/plain-default.md", line: 85 },
      { path: "/notes/found.md", line: 90 },
      { path: "/notes/prompted.md,old", line: 91 },
      { path: "/notes/pct.md", line: 92 },
      { path: "/scripts/run.sh", line: 93 },
      { path: "/notes/my guide.md", line: 94 },
    ]);
  });

  test("ends a <<- heredoc only at a delimiter the source indents with tabs", () => {
    const spaces = [
      "```bash",
      "cat <<-EOF",
      "    EOF",
      "It's ${CLAUDE_PLUGIN_ROOT}/notes/four.md,",
      "EOF",
      "```",
    ].join("\n");
    const indentedByTab = [
      "\tcat <<-EOF",
      "\t\tEOF",
      "\tcat ${CLAUDE_PLUGIN_ROOT}/notes/in\\ dented.md",
    ].join("\n");
    const afterIndented = [
      "\tAn indented code block",
      "",
      "```bash",
      "cat <<-EOF",
      "    EOF",
      "It's ${CLAUDE_PLUGIN_ROOT}/notes/shifted.md,",
      "\tEOF",
      "```",
    ].join("\n");

    expect(
      [spaces, indentedByTab, afterIndented].flatMap((markdown) =>
        variablePaths(markdown).map(({ path }) => path),
      ),
    ).toEqual(["/notes/four.md", "/notes/in dented.md", "/notes/shifted.md"]);
  });

  test("reads a span Claude Code runs as a shell reads it", () => {
    const markdown = [
      "Run !`cat ${CLAUDE_PLUGIN_ROOT}/README.md,old` and `${CLAUDE_PLUGIN_ROOT}/a.md,b`.",
      "",
      "```!",
      "cat ${CLAUDE_PLUGIN_ROOT}/notes,v2.md",
      "```",
    ].join("\n");

    expect(
      variablePaths(markdown).map(({ path, kind }) => ({ path, kind })),
    ).toEqual([
      { path: "/README.md,old", kind: "shell" },
      { path: "/a.md", kind: "code" },
      { path: "/notes,v2.md", kind: "shell" },
    ]);
  });

  test("leaves a quoted or escaped glob in code literal, and a placeholder or variable open", () => {
    const markdown = [
      "```bash",
      'cat "${CLAUDE_PLUGIN_ROOT}/docs/file[1].md" ${CLAUDE_PLUGIN_ROOT}/docs/\\*.md',
      'ls ${CLAUDE_PLUGIN_ROOT}/docs/*.md "${CLAUDE_PLUGIN_ROOT}/skills/<name>/SKILL.md"',
      'bun "${CLAUDE_PLUGIN_ROOT}/scripts/$NAME.ts" "${CLAUDE_PLUGIN_ROOT}/docs/\\$file.md"',
      'cat ${CLAUDE_PLUGIN_ROOT}/reports/report-`date +%F`.md "${CLAUDE_PLUGIN_ROOT}/logs/`date`.log"',
      "```",
      "Any of ${CLAUDE_PLUGIN_ROOT}/docs/*.md, or [a list](${CLAUDE_PLUGIN_ROOT}/docs/list%5B1%5D.md).",
      "Write `${CLAUDE_PLUGIN_ROOT}/docs/file-<version>.json`.",
    ].join("\n");

    expect(
      variablePaths(markdown).map(({ path, knownPath }) => ({
        path,
        knownPath,
      })),
    ).toEqual([
      { path: "/docs/file[1].md", knownPath: "/docs/file[1].md" },
      { path: "/docs/*.md", knownPath: "/docs/*.md" },
      { path: "/docs/*.md", knownPath: "/docs/" },
      { path: "/skills/<name>/SKILL.md", knownPath: "/skills/" },
      { path: "/scripts/$NAME.ts", knownPath: "/scripts/" },
      { path: "/docs/$file.md", knownPath: "/docs/$file.md" },
      { path: "/reports/report-", knownPath: "/reports/" },
      { path: "/logs/`date`.log", knownPath: "/logs/" },
      { path: "/docs/*.md", knownPath: "/docs/" },
      { path: "/docs/list[1].md", knownPath: "/docs/list[1].md" },
      { path: "/docs/file-<version>.json", knownPath: "/docs/" },
    ]);
  });

  test("reads frontmatter as YAML decodes it, and as written when it does not parse", () => {
    const decoded = [
      "---",
      "allowed-tools:",
      '  - "Bash(\\"${CLAUDE_SKILL_DIR}/scripts/run.sh\\" *)"',
      "  - Bash(cat ${CLAUDE_SKILL_DIR}/notes\\ draft.md)",
      "# Old: ${CLAUDE_PLUGIN_ROOT}/removed.sh",
      "hooks:",
      "  - Bash(${CLAUDE_PLUGIN_ROOT}/scripts/check.sh:*)",
      "  - PreToolUse:",
      "      - hooks:",
      "          - type: command",
      "            command: ${CLAUDE_PLUGIN_ROOT}/scripts/build\\ index.sh --all",
      "---",
    ].join("\n");
    const broken = "---\nname: [demo\nx: ${CLAUDE_PLUGIN_ROOT}/a.md\n---\n";

    expect(
      [...variablePaths(decoded), ...variablePaths(broken)].map(
        ({ path, line }) => ({ path, line }),
      ),
    ).toEqual([
      { path: "/scripts/run.sh", line: 3 },
      { path: "/notes draft.md", line: 4 },
      { path: "/scripts/check.sh", line: 7 },
      { path: "/scripts/build index.sh", line: 11 },
      { path: "/a.md", line: 3 },
    ]);
  });

  test("reads a YAML value once under each key that names it, a cycle included", () => {
    const repeated = [
      "---",
      'paths: &paths ["Bash(\\"${CLAUDE_PLUGIN_ROOT}/a.md\\")"]',
      "again: [*paths, *paths]",
      "loop: &loop [*loop, *paths]",
      "---",
    ].join("\n");
    const aliased = [
      "---",
      'description: &command "${CLAUDE_PLUGIN_ROOT}/README.md,old"',
      "hooks:",
      '  notes: &list ["${CLAUDE_PLUGIN_ROOT}/docs/a.md,old"]',
      "  PreToolUse:",
      "    - hooks:",
      "        - type: command",
      "          command: *command",
      "        - type: command",
      "          command: *list",
      "---",
    ].join("\n");

    const globbed = [
      "---",
      "description: &glob 'cat \"${CLAUDE_PLUGIN_ROOT}/scripts/*.ts\"'",
      "hooks:",
      "  PreToolUse:",
      "    - hooks:",
      "        - type: command",
      "          command: *glob",
      "---",
    ].join("\n");

    expect(variablePaths(repeated).map(({ path }) => path)).toEqual(["/a.md"]);
    expect(
      variablePaths(globbed).map(({ path, knownPath, kind }) => ({
        path,
        knownPath,
        kind,
      })),
    ).toEqual([
      { path: "/scripts/*.ts", knownPath: "/scripts/", kind: "text" },
      { path: "/scripts/*.ts", knownPath: "/scripts/*.ts", kind: "hook" },
    ]);
    expect(
      variablePaths(aliased).map(({ path, line, kind }) => ({
        path,
        line,
        kind,
      })),
    ).toEqual([
      { path: "/README.md", line: 2, kind: "text" },
      { path: "/README.md,old", line: 2, kind: "hook" },
      { path: "/docs/a.md", line: 4, kind: "text" },
      { path: "/docs/a.md,old", line: 4, kind: "hook" },
    ]);
  });

  test("reads an exec-form hook's command and args as written", () => {
    const markdown = [
      "---",
      "hooks:",
      "  PreToolUse:",
      "    - hooks:",
      "        - type: command",
      "          command: ${CLAUDE_PLUGIN_ROOT}/bin/tool",
      "          args:",
      "            - ${CLAUDE_PLUGIN_ROOT}/notes/a b.md,old",
      "            - $CLAUDE_PLUGIN_ROOT/bare.sh",
      "        - type: command",
      "          command: cat ${CLAUDE_PLUGIN_ROOT}/notes/shell\\ file.md",
      "          args: not a list",
      "        - type: command",
      "          command: sh",
      "          args:",
      "            - -c",
      "            - 'cat \"${CLAUDE_PLUGIN_ROOT}/notes/script file.md\"'",
      "        - type: command",
      "          command: echo",
      "          args: &shared [-c, 'cat \"${CLAUDE_PLUGIN_ROOT}/notes/shared file.md\"']",
      "        - type: command",
      "          command: sh",
      "          args: *shared",
      "        - type: command",
      "          command: env",
      "          args: [\"-Ssh -c 'cat $CLAUDE_PLUGIN_ROOT/notes/split-fm.md'\"]",
      "        - type: command",
      "          command: env",
      '          args: ["PATH=${CLAUDE_PLUGIN_ROOT}/fm-bin:/usr/bin", tool]',
      "        - type: command",
      "          command: pwsh",
      "          args: [-c, \"& '${CLAUDE_PLUGIN_ROOT}/scripts/fm.ps1'\"]",
      "---",
    ].join("\n");

    expect(
      variablePaths(markdown).map(({ path, kind }) => ({ path, kind })),
    ).toEqual([
      { path: "/bin/tool", kind: "literal" },
      { path: "/notes/a b.md,old", kind: "literal" },
      { path: "/notes/shell file.md", kind: "hook" },
      { path: "/notes/script file.md", kind: "shell" },
      { path: '/notes/shared file.md"', kind: "literal" },
      { path: "/notes/shared file.md", kind: "shell" },
      { path: "/notes/split-fm.md", kind: "shell" },
      { path: "/fm-bin/", kind: "assignment" },
    ]);
  });

  test("reads a bare $CLAUDE_PLUGIN_ROOT only where a hook command's shell expands it", () => {
    const markdown = [
      "---",
      "description: Runs $CLAUDE_PLUGIN_ROOT/description.md",
      "hooks:",
      "  PreToolUse:",
      "    - hooks:",
      "        - type: command",
      `          command: cat "$CLAUDE_PLUGIN_ROOT/scripts/bare.sh" '$CLAUDE_PLUGIN_ROOT/quoted.sh' \\$CLAUDE_PLUGIN_ROOT/escaped.sh $CLAUDE_PLUGIN_ROOTS/other.sh`,
      "---",
      "",
      "Read $CLAUDE_PLUGIN_ROOT/body.md, then `$CLAUDE_PLUGIN_ROOT/code.md`.",
      "",
      "```bash",
      "cat $CLAUDE_PLUGIN_ROOT/block.md",
      "```",
    ].join("\n");
    const broken = "---\nname: [demo\nx: $CLAUDE_PLUGIN_ROOT/a.md\n---\n";

    expect(
      variablePaths(markdown).map(({ path, line }) => ({ path, line })),
    ).toEqual([{ path: "/scripts/bare.sh", line: 7 }]);
    expect(variablePaths(broken)).toEqual([]);
  });

  test("finds a variable YAML spells with hex escapes, and leaves one YAML keeps as written", () => {
    const markdown = [
      "---",
      "allowed-tools:",
      '  - "Bash(\\x24{CLAUDE_PLUGIN_ROOT}/scripts/hex.sh *)"',
      '  - "Bash(\\u0024\\u007BCLAUDE_PLUGIN_ROOT}/scripts/unicode.sh *)"',
      "  - Bash(\\x24{CLAUDE_PLUGIN_ROOT}/scripts/plain.sh *)",
      "  - 'Bash(\\x24{CLAUDE_PLUGIN_ROOT}/scripts/single.sh *)'",
      "---",
    ].join("\n");

    expect(
      variablePaths(markdown).map(({ path, line }) => ({ path, line })),
    ).toEqual([
      { path: "/scripts/hex.sh", line: 3 },
      { path: "/scripts/unicode.sh", line: 4 },
    ]);
  });

  test("decodes the escapes and entity references in a link destination", () => {
    const markdown = [
      "[a](${CLAUDE_PLUGIN_ROOT}/README&#46;md) [b](${CLAUDE_PLUGIN_ROOT}/docs/a\\_b.md) [c](\\${CLAUDE_PLUGIN_ROOT}/escaped.md)",
      "",
      "[unused]: ${CLAUDE_PLUGIN_ROOT}/unused&#x2E;md",
    ].join("\n");

    expect(
      variablePaths(markdown).map(({ path, line }) => ({ path, line })),
    ).toEqual([
      { path: "/README.md", line: 1 },
      { path: "/docs/a_b.md", line: 1 },
      { path: "/escaped.md", line: 1 },
      { path: "/unused.md", line: 3 },
    ]);
    expect(
      variablePaths(
        "<https://example.com/?file=${CLAUDE_PLUGIN_ROOT}/missing.md>",
      ),
    ).toEqual([]);
    expect(
      variablePaths(
        [
          "> [config]: https://example.com/?file=${CLAUDE_PLUGIN_ROOT}/sample.json",
          "",
          "- [item]: ${CLAUDE_PLUGIN_ROOT}/listed.md",
        ].join("\n"),
      ).map(({ path, kind }) => ({ path, kind })),
    ).toEqual([{ path: "/listed.md", kind: "link" }]);
  });
});

describe("installedPlugin", () => {
  test("holds the files a commit could carry and their folders, never an ignored file or a nested checkout", async () => {
    const root = await gitRepo({
      ".gitignore": "*.local.md\n",
      "references/guide.md": "",
      "references/notes.local.md": "",
      ".fleet/scripts/validate-plugin.ts": "",
    });

    Bun.spawnSync(["git", "init", "--quiet"], { cwd: join(root, ".fleet") });

    try {
      const { files, folders } = installedPlugin(root);

      expect([...files].toSorted()).toEqual([
        ".gitignore",
        "references/guide.md",
      ]);
      expect([...folders].toSorted()).toEqual(["", "references"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  test("skips a tracked file since replaced by a folder", async () => {
    const root = await gitRepo({ "README.md": "", docs: "" });

    try {
      expect(stagedFiles(root)).toEqual(["README.md", "docs"]);
      await rm(join(root, "docs"));
      await mkdir(join(root, "docs"));

      const { files, folders } = installedPlugin(root);

      expect([...files]).toEqual(["README.md"]);
      expect([...folders]).toEqual([""]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("skips a tracked file under a folder since replaced by a file", async () => {
    const root = await gitRepo({ "notes/draft.md": "" });

    try {
      expect(stagedFiles(root)).toEqual(["notes/draft.md"]);
      await rm(join(root, "notes"), { recursive: true });
      await Bun.write(join(root, "notes"), "");

      expect([...installedPlugin(root).files]).toEqual(["notes"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

/** Stages every file, whatever the ignore rules say, and lists the index. */
function stagedFiles(root: string): string[] {
  expect(
    Bun.spawnSync(["git", "add", "--force", "."], { cwd: root }).exitCode,
  ).toBe(0);

  return Bun.spawnSync(["git", "ls-files"], { cwd: root })
    .stdout.toString()
    .split("\n")
    .filter((path) => path !== "");
}

function commandHook(command: string): { type: string; command: string } {
  return { type: "command", command };
}

describe("hookPathProblems", () => {
  test("names each script a command hook names that the plugin does not hold", async () => {
    const root = await gitRepo({
      ".gitignore": "*.local.sh\n",
      "scripts/check.sh": "",
      "scripts/check me.sh": "",
      "scripts/ignored.local.sh": "",
    });
    const json = JSON.stringify(
      {
        description: "Runs ${CLAUDE_PLUGIN_ROOT}/nothing.md",
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                commandHook('"${CLAUDE_PLUGIN_ROOT}/scripts/check.sh" --fast'),
                commandHook("bun ${CLAUDE_PLUGIN_ROOT}/scripts/gone.ts"),
                commandHook("${CLAUDE_PLUGIN_ROOT}/scripts/ignored.local.sh"),
                commandHook("${CLAUDE_SKILL_DIR}/x.sh"),
                commandHook("${CLAUDE_PLUGIN_ROOT}/scripts/check\\ me.sh"),
                commandHook("DOLLAR{CLAUDE_PLUGIN_ROOT}/scripts/escaped.sh"),
                commandHook('"$CLAUDE_PLUGIN_ROOT/scripts/bare.sh"'),
                commandHook("echo '$CLAUDE_PLUGIN_ROOT/quoted.sh'"),
                commandHook("sh -c 'cat $CLAUDE_PLUGIN_ROOT/scripts/inner.sh'"),
              ],
            },
          ],
        },
      },
      null,
      2,
    ).replace("DOLLAR", String.raw`\u0024`);

    try {
      expect(
        hookPathProblems(installedPlugin(root), "hooks/hooks.json", json),
      ).toEqual([
        {
          path: "hooks/hooks.json",
          line: 14,
          message:
            "names ${CLAUDE_PLUGIN_ROOT}/scripts/gone.ts, which does not exist. Fix the path or remove it.",
        },
        {
          path: "hooks/hooks.json",
          line: 18,
          message:
            "names ${CLAUDE_PLUGIN_ROOT}/scripts/ignored.local.sh, which git leaves out of the plugin. Commit the file, fix the path or remove it.",
        },
        {
          path: "hooks/hooks.json",
          line: 30,
          message:
            "names ${CLAUDE_PLUGIN_ROOT}/scripts/escaped.sh, which does not exist. Fix the path or remove it.",
        },
        {
          path: "hooks/hooks.json",
          line: 34,
          message:
            "names ${CLAUDE_PLUGIN_ROOT}/scripts/bare.sh, which does not exist. Fix the path or remove it.",
        },
        {
          path: "hooks/hooks.json",
          line: 42,
          message:
            "names ${CLAUDE_PLUGIN_ROOT}/scripts/inner.sh, which does not exist. Fix the path or remove it.",
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("hookCommandPaths", () => {
  test("reads a $'...' string as Bash decodes it, a heredoc delimiter included", () => {
    const json = JSON.stringify({
      hooks: {
        SessionStart: [
          {
            hooks: [
              "cat \"${CLAUDE_PLUGIN_ROOT}/notes/\"$'suffix.md'",
              "cat $CLAUDE_PLUGIN_ROOT/notes/plain$'-suffix.md'",
              String.raw`cat "$CLAUDE_PLUGIN_ROOT/notes/"$'caf\xc3\xa9.md'`,
              String.raw`cat "$CLAUDE_PLUGIN_ROOT/notes/"$'nul\0.md'`,
              String.raw`cat "$CLAUDE_PLUGIN_ROOT/notes/"$'_\x41_\101_\501_\u0042_\U00000043_\ca_\c?_\t_\q_\'_\\_\x_\U00110000_\e_\?_\"_\a_\b_\f_\n_\r_\v_\E_.md'`,
              [
                String.raw`cat <<$'E\'F'`,
                "See ${CLAUDE_PLUGIN_ROOT}/notes/body.md",
                "E'F",
                'cat "${CLAUDE_PLUGIN_ROOT}/notes/after-body.md"',
              ].join("\n"),
            ].map(commandHook),
          },
        ],
      },
    });

    expect(hookCommandPaths(json).map(({ path }) => path)).toEqual([
      "/notes/suffix.md",
      "/notes/plain-suffix.md",
      "/notes/café.md",
      "/notes/nul",
      "/notes/_A_A_A_B_C_\x01_\x7f_\t_\\q_'_\\_\\x_\\U00110000_\x1b_?_\"_\x07_\b_\f_\n_\r_\v_\x1b_.md",
      "/notes/after-body.md",
    ]);
  });

  test("reads a braced variable in a shell-form hook only where its shell expands it", () => {
    const json = JSON.stringify({
      hooks: {
        SessionStart: [
          {
            hooks: [
              "echo ok # see ${CLAUDE_PLUGIN_ROOT}/removed.md",
              "echo '${CLAUDE_PLUGIN_ROOT}/quoted.md'",
              'cat "${CLAUDE_PLUGIN_ROOT}/scripts/real.sh"',
              "sh -c 'cat ${CLAUDE_PLUGIN_ROOT}/scripts/inner.sh'",
            ].map(commandHook),
          },
          {
            hooks: [
              {
                type: "command",
                command: "echo",
                args: ["'${CLAUDE_PLUGIN_ROOT}/written.md'"],
              },
            ],
          },
        ],
      },
    });
    const markdown = [
      "---",
      "hooks:",
      "  SessionStart:",
      "    - hooks:",
      "        - type: command",
      "          command: echo '${CLAUDE_PLUGIN_ROOT}/frontmatter.md'",
      "---",
      "```bash",
      "echo '${CLAUDE_PLUGIN_ROOT}/body.md'",
      "```",
    ].join("\n");

    expect(hookCommandPaths(json).map(({ path }) => path)).toEqual([
      "/scripts/real.sh",
      "/scripts/inner.sh",
      "/written.md'",
    ]);
    expect(variablePaths(markdown).map(({ path }) => path)).toEqual([
      "/body.md",
    ]);
  });

  test("leaves a shell-form PowerShell command unread, in hooks.json and in frontmatter", () => {
    const command = "& '${CLAUDE_PLUGIN_ROOT}/docs/report''s guide.md'";
    const json = JSON.stringify({
      hooks: {
        SessionStart: [
          {
            hooks: [
              { type: "command", command, shell: "powershell" },
              {
                type: "command",
                command: "pwsh",
                args: ["${CLAUDE_PLUGIN_ROOT}/scripts/run.ps1"],
                shell: "powershell",
              },
            ],
          },
        ],
      },
    });
    const markdown = [
      "---",
      "hooks:",
      "  SessionStart:",
      "    - hooks:",
      "        - type: command",
      `          command: "${command}"`,
      "          shell: powershell",
      "---",
      "Body",
    ].join("\n");

    expect(hookCommandPaths(json).map(({ path }) => path)).toEqual([
      "/scripts/run.ps1",
    ]);
    expect(variablePaths(markdown)).toEqual([]);
  });

  test("expands a bare variable in each shell a -c script passes through", () => {
    const json = JSON.stringify({
      hooks: {
        SessionStart: [
          {
            hooks: [
              String.raw`sh -c "cat '$CLAUDE_PLUGIN_ROOT/scripts/outer.sh'"`,
              String.raw`sh -c "cat \"\$CLAUDE_PLUGIN_ROOT/scripts/inner.sh\""`,
              String.raw`sh -c 'cat "\$CLAUDE_PLUGIN_ROOT/scripts/never.sh"'`,
              String.raw`"/bin/sh" -c 'cat $CLAUDE_PLUGIN_ROOT/scripts/quoted-shell.sh'`,
              "sh \\\n  -c 'cat $CLAUDE_PLUGIN_ROOT/scripts/continued.sh'",
              String.raw`if sh -c 'cat "$CLAUDE_PLUGIN_ROOT/scripts/if.sh"'; then :; fi`,
              'sh -c "cat $CLAUDE_PLUGIN_ROOT/scripts/READ\\\nME.md"',
              String.raw`env LABEL='release notes' sh -c 'cat "$CLAUDE_PLUGIN_ROOT/scripts/labeled.sh"'`,
              String.raw`> /dev/null sh -c 'cat "$CLAUDE_PLUGIN_ROOT/scripts/redirected.sh"'`,
              String.raw`2>&1 sh -c 'cat "$CLAUDE_PLUGIN_ROOT/scripts/both.sh"'`,
              String.raw`case prod in prod) sh -c 'test -f "$CLAUDE_PLUGIN_ROOT/scripts/cased.sh"';; esac`,
              String.raw`printf $'it\'s ready\n'; cat "$CLAUDE_PLUGIN_ROOT/scripts/after-ansi.sh"`,
              String.raw`printf $'it\'s' && LABEL='x' sh -c 'cat $CLAUDE_PLUGIN_ROOT/scripts/ansi-then-c.sh'`,
              String.raw`echo \$'it\'s "$CLAUDE_PLUGIN_ROOT/scripts/escaped-ansi.sh"`,
              String.raw`env --split-string="sh -c 'cat \$CLAUDE_PLUGIN_ROOT/scripts/split.sh'"`,
              String.raw`PATH+=:/usr/bin bash -c 'cat "$CLAUDE_PLUGIN_ROOT/scripts/appended.sh"'`,
              String.raw`sudo -Eu root sh -c 'cat $CLAUDE_PLUGIN_ROOT/scripts/bundled.sh'`,
              String.raw`env -uTRACE sh -c 'cat $CLAUDE_PLUGIN_ROOT/scripts/attached.sh'`,
              String.raw`bash -c $'cat "$CLAUDE_PLUGIN_ROOT/scripts/READ\x4dE.md"'`,
              String.raw`sh >$(printf /dev/null) -c 'cat $CLAUDE_PLUGIN_ROOT/scripts/substituted.sh'`,
              "sh >`printf /dev/null` -c 'cat $CLAUDE_PLUGIN_ROOT/scripts/backticked.sh'",
            ].map(commandHook),
          },
        ],
      },
    });

    expect(hookCommandPaths(json).map(({ path }) => path)).toEqual([
      "/scripts/outer.sh",
      "/scripts/inner.sh",
      "/scripts/quoted-shell.sh",
      "/scripts/continued.sh",
      "/scripts/if.sh",
      "/scripts/README.md",
      "/scripts/labeled.sh",
      "/scripts/redirected.sh",
      "/scripts/both.sh",
      "/scripts/cased.sh",
      "/scripts/after-ansi.sh",
      "/scripts/ansi-then-c.sh",
      "/scripts/escaped-ansi.sh",
      "/scripts/split.sh",
      "/scripts/appended.sh",
      "/scripts/bundled.sh",
      "/scripts/attached.sh",
      "/scripts/README.md",
      "/scripts/substituted.sh",
      "/scripts/backticked.sh",
    ]);
  });

  test("opens a path at a Bash extended glob", () => {
    const json = JSON.stringify({
      hooks: {
        SessionStart: [
          {
            hooks: [
              "cat ${CLAUDE_PLUGIN_ROOT}/scripts/@(lint|test).sh",
              "cat ${CLAUDE_PLUGIN_ROOT}/notes/!(draft).md",
            ].map(commandHook),
          },
        ],
      },
    });

    expect(
      hookCommandPaths(json).map(({ path, knownPath }) => ({
        path,
        knownPath,
      })),
    ).toEqual([
      { path: "/scripts/@", knownPath: "/scripts/" },
      { path: "/notes/!", knownPath: "/notes/" },
    ]);
  });

  test("reads the words env -S splits in a shell-form hook as env reads them", () => {
    const json = JSON.stringify({
      hooks: {
        SessionStart: [
          {
            hooks: [
              "env -S 'cat ${CLAUDE_PLUGIN_ROOT}/notes/report[1].md'",
              "env -S 'cat $CLAUDE_PLUGIN_ROOT/notes/unbraced.md'",
              "env -S \"cat '\\${CLAUDE_PLUGIN_ROOT}/notes/env-quoted.md'\"",
              "env -S 'sh -c' 'cat $CLAUDE_PLUGIN_ROOT/scripts/after-split.sh'",
              "env -S 'sh -c \"cat $CLAUDE_PLUGIN_ROOT/scripts/inner.sh\"'",
              "env -S 'PATH=${CLAUDE_PLUGIN_ROOT}/split-bin:/usr/bin tool'",
              "env -S 'cat ${CLAUDE_PLUGIN_ROOT}/notes/kept.md \\c ${CLAUDE_PLUGIN_ROOT}/notes/cut.md'",
              "env -S 'cat ${CLAUDE_PLUGIN_ROOT}/notes/before.md #${CLAUDE_PLUGIN_ROOT}/notes/comment.md'",
              "env -P /usr/bin sh -c 'cat $CLAUDE_PLUGIN_ROOT/scripts/altpath.sh'",
              'env -S \'env -S "sh -c" "cat $CLAUDE_PLUGIN_ROOT/scripts/twice.sh"\'',
            ].map(commandHook),
          },
        ],
      },
    });

    expect(
      hookCommandPaths(json).map(({ path, knownPath }) => ({
        path,
        knownPath,
      })),
    ).toEqual([
      { path: "/notes/report[1].md", knownPath: "/notes/report[1].md" },
      { path: "/scripts/after-split.sh", knownPath: "/scripts/after-split.sh" },
      { path: "/scripts/inner.sh", knownPath: "/scripts/inner.sh" },
      { path: "/split-bin/", knownPath: "/split-bin/" },
      { path: "/notes/kept.md", knownPath: "/notes/kept.md" },
      { path: "/notes/before.md", knownPath: "/notes/before.md" },
      { path: "/scripts/altpath.sh", knownPath: "/scripts/altpath.sh" },
      { path: "/scripts/twice.sh", knownPath: "/scripts/twice.sh" },
    ]);
  });

  test("opens a path where the shell around a -c script, or env -S, expands a part", () => {
    const json = JSON.stringify({
      hooks: {
        SessionStart: [
          {
            hooks: [
              "bash -c \"cat '${CLAUDE_PLUGIN_ROOT}/notes/$GUIDE.md'\"",
              "bash -c \"cat '${CLAUDE_PLUGIN_ROOT}/notes/\\$GUIDE.md'\"",
              "bash -c \"cat '${CLAUDE_PLUGIN_ROOT}/notes/`echo x`.md'\"",
              'env -S "cat ${CLAUDE_PLUGIN_ROOT}/notes/$GUIDE.md"',
              'sh -c "cat \'"${CLAUDE_PLUGIN_ROOT}/notes/$GUIDE.md"\'"',
              "env -S 'cat ${CLAUDE_PLUGIN_ROOT}/notes/${GUIDE}.md'",
              "env -S 'cat ${CLAUDE_PLUGIN_ROOT}/notes/\\${GUIDE}.md'",
              "env -S \"cat '${CLAUDE_PLUGIN_ROOT}/notes/\\${GUIDE}.md'\"",
              "env -S 'cat \\${CLAUDE_PLUGIN_ROOT}/notes/escaped.md'",
            ].map(commandHook),
          },
          {
            hooks: [
              {
                type: "command",
                command: "env",
                args: ["-S", "cat ${CLAUDE_PLUGIN_ROOT}/notes/${GUIDE}.md"],
              },
            ],
          },
        ],
      },
    });

    expect(
      hookCommandPaths(json).map(({ path, knownPath }) => ({
        path,
        knownPath,
      })),
    ).toEqual([
      { path: "/notes/$GUIDE.md", knownPath: "/notes/" },
      { path: "/notes/$GUIDE.md", knownPath: "/notes/$GUIDE.md" },
      { path: "/notes/`echo x`.md", knownPath: "/notes/" },
      { path: "/notes/$GUIDE.md", knownPath: "/notes/" },
      { path: "/notes/$GUIDE.md", knownPath: "/notes/" },
      { path: "/notes/${GUIDE}.md", knownPath: "/notes/" },
      { path: "/notes/${GUIDE}.md", knownPath: "/notes/${GUIDE}.md" },
      { path: "/notes/${GUIDE}.md", knownPath: "/notes/${GUIDE}.md" },
      { path: "/notes/${GUIDE}.md", knownPath: "/notes/" },
    ]);
  });

  test("keeps a glob in a [[ ]] operand as part of the file name, except in a pattern", () => {
    const json = JSON.stringify({
      hooks: {
        SessionStart: [
          {
            hooks: [
              '[[ -f "${CLAUDE_PLUGIN_ROOT}"/notes/[v]alidate.md ]]',
              "[[ $file == ${CLAUDE_PLUGIN_ROOT}/notes/*.md ]]",
              "if [[ -f a && -f ${CLAUDE_PLUGIN_ROOT}/notes/b[1].md ]]; then :; fi",
              "! [[ -d ${CLAUDE_PLUGIN_ROOT}/notes/c-? ]]",
              "[[ -f x ]] && cat ${CLAUDE_PLUGIN_ROOT}/notes/d[1].md",
              "echo [[ -f ${CLAUDE_PLUGIN_ROOT}/notes/e[1].md",
              "true; [[ -f ${CLAUDE_PLUGIN_ROOT}/notes/f[1].md ]]",
              "[[ $file = ${CLAUDE_PLUGIN_ROOT}/notes/g-*.md ]]",
            ].map(commandHook),
          },
        ],
      },
    });

    expect(
      hookCommandPaths(json).map(({ path, knownPath }) => ({
        path,
        knownPath,
      })),
    ).toEqual([
      { path: "/notes/[v]alidate.md", knownPath: "/notes/[v]alidate.md" },
      { path: "/notes/*.md", knownPath: "/notes/" },
      { path: "/notes/b[1].md", knownPath: "/notes/b[1].md" },
      { path: "/notes/c-?", knownPath: "/notes/c-?" },
      { path: "/notes/d[1].md", knownPath: "/notes/" },
      { path: "/notes/e[1].md", knownPath: "/notes/" },
      { path: "/notes/f[1].md", knownPath: "/notes/f[1].md" },
      { path: "/notes/g-*.md", knownPath: "/notes/" },
    ]);
  });

  test("keeps a glob in a shell assignment as part of the file name", () => {
    const json = JSON.stringify({
      hooks: {
        SessionStart: [
          {
            hooks: [
              "export PATH=${CLAUDE_PLUGIN_ROOT}/tools-*:$PATH",
              "NOTES=${CLAUDE_PLUGIN_ROOT}/notes/draft-?.md tool",
              "cat ${CLAUDE_PLUGIN_ROOT}/notes/draft-[ab].md",
              "LIST=${CLAUDE_PLUGIN_ROOT}/notes/{a,b}.md tool",
              "TOOL=${CLAUDE_PLUGIN_ROOT}/bin/$ARCH/tool run",
              "CONFIG=${CLAUDE_PLUGIN_ROOT}/notes/a:b.md tool",
              'env "NOTES="${CLAUDE_PLUGIN_ROOT}/notes/quoted-*.md tool',
            ].map(commandHook),
          },
        ],
      },
    });

    expect(
      hookCommandPaths(json).map(({ path, knownPath }) => ({
        path,
        knownPath,
      })),
    ).toEqual([
      { path: "/tools-*/", knownPath: "/tools-*/" },
      { path: "/notes/draft-?.md", knownPath: "/notes/draft-?.md" },
      { path: "/notes/draft-[ab].md", knownPath: "/notes/" },
      { path: "/notes/{a,b}.md", knownPath: "/notes/" },
      { path: "/bin/$ARCH/tool", knownPath: "/bin/" },
      { path: "/notes/a:b.md", knownPath: "/notes/a:b.md" },
      { path: "/notes/quoted-*.md", knownPath: "/notes/quoted-*.md" },
    ]);
    expect(
      variablePaths("Run `NOTES=${CLAUDE_PLUGIN_ROOT}/notes/*.md tool`.").map(
        ({ path, knownPath }) => ({ path, knownPath }),
      ),
    ).toEqual([{ path: "/notes/*.md", knownPath: "/notes/" }]);
  });

  test("ends a path at the comma or brace of a Bash brace expansion", () => {
    const json = JSON.stringify({
      hooks: {
        SessionStart: [
          {
            hooks: [
              'cat {"${CLAUDE_PLUGIN_ROOT}"/README.md,"${CLAUDE_PLUGIN_ROOT}"/notes/guide.md}',
              "cat {${CLAUDE_PLUGIN_ROOT}/notes/a.md,${CLAUDE_PLUGIN_ROOT}/notes/b.md}",
              'cat {"a}",${CLAUDE_PLUGIN_ROOT}/notes/double.md}',
              "cat {'a}',${CLAUDE_PLUGIN_ROOT}/notes/single.md}",
              "cat {a\\},${CLAUDE_PLUGIN_ROOT}/notes/escaped.md}",
              'cat {a,"${CLAUDE_PLUGIN_ROOT}/notes/c,d.md"}',
              'cat "${FILE:-${CLAUDE_PLUGIN_ROOT}/notes/e,f.md}"',
              "cat ${FILE:-${CLAUDE_PLUGIN_ROOT}/notes/g,h.md}",
              'cat "${CLAUDE_PLUGIN_ROOT}"/notes/{i,j}.md',
              'cat {a,"x}${CLAUDE_PLUGIN_ROOT}/notes/quoted-brace.md"}',
              "cat {a, ${CLAUDE_PLUGIN_ROOT}/notes/spaced.md}",
              "cat {old,new}${CLAUDE_PLUGIN_ROOT}/notes/k,l.md",
              'cat {"${CLAUDE_PLUGIN_ROOT}"/notes/m,"${CLAUDE_PLUGIN_ROOT}"/notes/n}.md',
              'cat {x,{"${CLAUDE_PLUGIN_ROOT}"/notes/o,p}/q,r}.md',
              'cat {"${CLAUDE_PLUGIN_ROOT}"/notes/s,t u}',
              'cat {"${CLAUDE_PLUGIN_ROOT}"/notes/{u,v}w,z}',
            ].map(commandHook),
          },
        ],
      },
    });

    expect(hookCommandPaths(json).map(({ path }) => path)).toEqual([
      "/README.md",
      "/notes/guide.md",
      "/notes/a.md",
      "/notes/b.md",
      "/notes/double.md",
      "/notes/single.md",
      "/notes/escaped.md",
      "/notes/c,d.md",
      "/notes/e,f.md",
      "/notes/g,h.md",
      "/notes/{i,j}.md",
      "/notes/quoted-brace.md",
      "/notes/spaced.md}",
      "/notes/k,l.md",
      "/notes/m.md",
      "/notes/n.md",
      "/notes/o/q.md",
      "/notes/s,t",
      "/notes/{u,v}w",
    ]);
    expect(
      variablePaths(
        "Run `cat {${CLAUDE_PLUGIN_ROOT}/notes/a.md,${CLAUDE_PLUGIN_ROOT}/notes/b.md}`.",
      ).map(({ path }) => path),
    ).toEqual(["/notes/a.md", "/notes/b.md"]);
  });

  test("reads PATH entries after a quoted or bundled prefix, and a path past nested defaults", () => {
    const json = JSON.stringify({
      hooks: {
        SessionStart: [
          {
            hooks: [
              '"/usr/bin/env" PATH="$CLAUDE_PLUGIN_ROOT/quoted-env:/usr/bin" printenv PATH',
              'env -iu TRACE PATH="${CLAUDE_PLUGIN_ROOT}/bundled:/usr/bin" tool',
              'cat "${FILE:-"${ALT:-${CLAUDE_PLUGIN_ROOT}/notes}/README.md"}"',
              'cat "${A:-${B:-"${CLAUDE_PLUGIN_ROOT}/notes"}/guide.md}"',
              'echo "Line one\nPATH=${CLAUDE_PLUGIN_ROOT}/notes/line.md"',
            ].map(commandHook),
          },
        ],
      },
    });

    expect(hookCommandPaths(json).map(({ path }) => path)).toEqual([
      "/quoted-env/",
      "/bundled/",
      "/notes/README.md",
      "/notes/guide.md",
      "/notes/line.md",
    ]);
  });

  test("reads an exec-form hook's command and args as written", () => {
    const json = JSON.stringify({
      hooks: {
        SessionStart: [
          {
            hooks: [
              {
                type: "command",
                command: "${CLAUDE_PLUGIN_ROOT}/bin/tool",
                args: [
                  "${CLAUDE_PLUGIN_ROOT}/scripts/*.sh",
                  "--config=${CLAUDE_PLUGIN_ROOT}/a b.json",
                  "$CLAUDE_PLUGIN_ROOT/bare.sh",
                  "${CLAUDE_PLUGIN_ROOT}/cache/${CLAUDE_PLUGIN_ROOT}",
                  7,
                ],
              },
              {
                type: "command",
                command: "/bin/bash",
                args: [
                  "-lc",
                  'test -f "${CLAUDE_PLUGIN_ROOT}/notes/script.md" && cat $CLAUDE_PLUGIN_ROOT/notes/bare.md',
                  "${CLAUDE_PLUGIN_ROOT}/notes/positional.md,old",
                ],
              },
              {
                type: "command",
                command: "python3",
                args: ["-c", "${CLAUDE_PLUGIN_ROOT}/notes/py thon.md"],
              },
              {
                type: "command",
                command: "bash",
                args: [
                  "-o",
                  "pipefail",
                  "-c",
                  'cat "${CLAUDE_PLUGIN_ROOT}/notes/opt file.md" more',
                ],
              },
              {
                type: "command",
                command: "bash",
                args: [
                  "run.sh",
                  "-c",
                  "${CLAUDE_PLUGIN_ROOT}/notes/operand file.md",
                ],
              },
              {
                type: "command",
                command: "bash",
                args: ["-c", "--", "cat $CLAUDE_PLUGIN_ROOT/notes/dashes.md"],
              },
              {
                type: "command",
                command: "env",
                args: ["-S", "sh -c 'cat $CLAUDE_PLUGIN_ROOT/notes/split.md'"],
              },
              {
                type: "command",
                command: "env",
                args: [
                  '--split-string=cat "${CLAUDE_PLUGIN_ROOT}/notes/split-eq.md"',
                ],
              },
              {
                type: "command",
                command: "env",
                args: ["-Ssh -c 'cat $CLAUDE_PLUGIN_ROOT/notes/split-sh.md'"],
              },
              {
                type: "command",
                command: "env",
                args: [
                  "PATH=${CLAUDE_PLUGIN_ROOT}/bin:/usr/bin:/bin",
                  "CLASSPATH=.:${CLAUDE_PLUGIN_ROOT}/lib/tool.jar:/opt",
                  "tool",
                ],
              },
              {
                type: "command",
                command: "printf",
                args: ["%s", "PATH=${CLAUDE_PLUGIN_ROOT}/README.md"],
              },
              {
                type: "command",
                command: "env",
                args: ["-C", "${CLAUDE_PLUGIN_ROOT}/work", "tool"],
              },
              {
                type: "command",
                command: "nohup",
                args: ["PATH=${CLAUDE_PLUGIN_ROOT}/notes/nohup.md", "tool"],
              },
              {
                type: "command",
                command: "env",
                args: [
                  "-iSsh -c 'cat $CLAUDE_PLUGIN_ROOT/notes/bundled-split.md'",
                ],
              },
              {
                type: "command",
                command: "env",
                args: ["-S", "cat ${CLAUDE_PLUGIN_ROOT}/notes/report[1].md"],
              },
              {
                type: "command",
                command: "env",
                args: [
                  "-S",
                  "PATH=${CLAUDE_PLUGIN_ROOT}/split-bin:/usr/bin tool",
                ],
              },
              {
                type: "command",
                command: "env",
                args: [
                  "-S",
                  "sh -c",
                  "cat $CLAUDE_PLUGIN_ROOT/notes/after-split.md",
                ],
              },
              {
                type: "command",
                command: "env",
                args: [
                  "-Ssh -c",
                  "cat $CLAUDE_PLUGIN_ROOT/notes/after-attached.md",
                ],
              },
              {
                type: "command",
                command: "env",
                args: [
                  "-S",
                  "sh -c '' 'cat $CLAUDE_PLUGIN_ROOT/notes/not-a-script.md'",
                ],
              },
              {
                type: "command",
                command: "env",
                args: [
                  '-Scat "${CLAUDE_PLUGIN_ROOT}/notes/my\\_config.json" ${CLAUDE_PLUGIN_ROOT}/notes/a.md\\_${CLAUDE_PLUGIN_ROOT}/notes/b.md \'${CLAUDE_PLUGIN_ROOT}/notes/single\\\'s.md\' "${CLAUDE_PLUGIN_ROOT}/notes/e\\f\\n\\r\\t\\v\\#\\$\\"\\\'\\\\\\q.md" ${CLAUDE_PLUGIN_ROOT}/notes/kept.md \\c ${CLAUDE_PLUGIN_ROOT}/notes/after-c.md',
                ],
              },
              {
                type: "command",
                command: "env",
                args: [
                  "-S",
                  "cat ${CLAUDE_PLUGIN_ROOT}/notes/before.md #${CLAUDE_PLUGIN_ROOT}/notes/comment.md",
                ],
              },
              {
                type: "command",
                command: "pwsh",
                args: [
                  "-File",
                  "${CLAUDE_PLUGIN_ROOT}/scripts/check.ps1",
                  "-CommandName",
                  "lint",
                  "-Config",
                  "${CLAUDE_PLUGIN_ROOT}/notes/config.json",
                ],
              },
              {
                type: "command",
                command: "pwsh",
                args: [
                  "-NoProfile",
                  "-File",
                  "${CLAUDE_PLUGIN_ROOT}/scripts/run.ps1",
                ],
              },
              {
                type: "command",
                command: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
                args: [
                  "-NoProfile",
                  "-Command",
                  "& '${CLAUDE_PLUGIN_ROOT}/scripts/quoted.ps1'",
                ],
              },
              {
                type: "command",
                command: "cat",
                args: [
                  "${CLAUDE_PLUGIN_ROOT}/docs/${RELEASE}.md",
                  "${CLAUDE_PLUGIN_ROOT}/data/${user_config.name}.json",
                ],
              },
              {
                type: "command",
                command: "sudo",
                args: [
                  "-S",
                  "sh",
                  "-c",
                  "cat $CLAUDE_PLUGIN_ROOT/notes/sudo.md",
                ],
              },
              {
                type: "command",
                command: "/usr/bin/env",
                args: [
                  "-i",
                  "-u",
                  "TRACE",
                  "DEBUG=1",
                  "sh",
                  "-c",
                  'cat "${CLAUDE_PLUGIN_ROOT}/notes/env.md" $CLAUDE_PLUGIN_ROOT/notes/env-bare.md',
                ],
              },
              {
                type: "command",
                command: "bash",
                args: [
                  "-euo",
                  "pipefail",
                  "--rcfile",
                  "rc",
                  "--norc",
                  "-c",
                  'cat "${CLAUDE_PLUGIN_ROOT}/notes/bundle file.md" more',
                ],
              },
              {
                type: "command",
                command: "bash",
                args: [
                  "--",
                  "-c",
                  "${CLAUDE_PLUGIN_ROOT}/notes/dashes file.md",
                ],
              },
            ],
          },
        ],
      },
    });

    expect(
      hookCommandPaths(json).map(({ path, knownPath, kind }) => ({
        path,
        knownPath,
        kind,
      })),
    ).toEqual([
      { path: "/bin/tool", knownPath: "/bin/tool", kind: "literal" },
      {
        path: "/scripts/*.sh",
        knownPath: "/scripts/*.sh",
        kind: "literal",
      },
      { path: "/a b.json", knownPath: "/a b.json", kind: "literal" },
      {
        path: "/cache/${CLAUDE_PLUGIN_ROOT}",
        knownPath: "/cache/",
        kind: "literal",
      },
      {
        path: "/notes/script.md",
        knownPath: "/notes/script.md",
        kind: "shell",
      },
      { path: "/notes/bare.md", knownPath: "/notes/bare.md", kind: "shell" },
      {
        path: "/notes/positional.md,old",
        knownPath: "/notes/positional.md,old",
        kind: "literal",
      },
      {
        path: "/notes/py thon.md",
        knownPath: "/notes/py thon.md",
        kind: "literal",
      },
      {
        path: "/notes/opt file.md",
        knownPath: "/notes/opt file.md",
        kind: "shell",
      },
      {
        path: "/notes/operand file.md",
        knownPath: "/notes/operand file.md",
        kind: "literal",
      },
      {
        path: "/notes/dashes.md",
        knownPath: "/notes/dashes.md",
        kind: "shell",
      },
      { path: "/notes/split.md", knownPath: "/notes/split.md", kind: "shell" },
      {
        path: "/notes/split-eq.md",
        knownPath: "/notes/split-eq.md",
        kind: "literal",
      },
      {
        path: "/notes/split-sh.md",
        knownPath: "/notes/split-sh.md",
        kind: "shell",
      },
      { path: "/bin/", knownPath: "/bin/", kind: "assignment" },
      {
        path: "/lib/tool.jar",
        knownPath: "/lib/tool.jar",
        kind: "assignment",
      },
      { path: "/README.md", knownPath: "/README.md", kind: "literal" },
      { path: "/work", knownPath: "/work", kind: "literal" },
      {
        path: "/notes/nohup.md",
        knownPath: "/notes/nohup.md",
        kind: "literal",
      },
      {
        path: "/notes/bundled-split.md",
        knownPath: "/notes/bundled-split.md",
        kind: "shell",
      },
      {
        path: "/notes/report[1].md",
        knownPath: "/notes/report[1].md",
        kind: "literal",
      },
      { path: "/split-bin/", knownPath: "/split-bin/", kind: "assignment" },
      {
        path: "/notes/after-split.md",
        knownPath: "/notes/after-split.md",
        kind: "shell",
      },
      {
        path: "/notes/after-attached.md",
        knownPath: "/notes/after-attached.md",
        kind: "shell",
      },
      {
        path: "/notes/my config.json",
        knownPath: "/notes/my config.json",
        kind: "literal",
      },
      { path: "/notes/a.md", knownPath: "/notes/a.md", kind: "literal" },
      { path: "/notes/b.md", knownPath: "/notes/b.md", kind: "literal" },
      {
        path: "/notes/single's.md",
        knownPath: "/notes/single's.md",
        kind: "literal",
      },
      {
        path: "/notes/e\f\n\r\t\u000b#$\"'\\\\q.md",
        knownPath: "/notes/e\f\n\r\t\u000b#$\"'\\\\q.md",
        kind: "literal",
      },
      { path: "/notes/kept.md", knownPath: "/notes/kept.md", kind: "literal" },
      {
        path: "/notes/before.md",
        knownPath: "/notes/before.md",
        kind: "literal",
      },
      {
        path: "/scripts/check.ps1",
        knownPath: "/scripts/check.ps1",
        kind: "literal",
      },
      {
        path: "/notes/config.json",
        knownPath: "/notes/config.json",
        kind: "literal",
      },
      {
        path: "/scripts/run.ps1",
        knownPath: "/scripts/run.ps1",
        kind: "literal",
      },
      {
        path: "/docs/${RELEASE}.md",
        knownPath: "/docs/${RELEASE}.md",
        kind: "literal",
      },
      {
        path: "/data/${user_config.name}.json",
        knownPath: "/data/",
        kind: "literal",
      },
      { path: "/notes/sudo.md", knownPath: "/notes/sudo.md", kind: "shell" },
      { path: "/notes/env.md", knownPath: "/notes/env.md", kind: "shell" },
      {
        path: "/notes/env-bare.md",
        knownPath: "/notes/env-bare.md",
        kind: "shell",
      },
      {
        path: "/notes/bundle file.md",
        knownPath: "/notes/bundle file.md",
        kind: "shell",
      },
      {
        path: "/notes/dashes file.md",
        knownPath: "/notes/dashes file.md",
        kind: "literal",
      },
    ]);
  });

  test("expands an unquoted heredoc body and runs its substitutions, never a quoted one's", () => {
    const json = JSON.stringify({
      hooks: {
        SessionStart: [
          {
            hooks: [
              commandHook(
                [
                  "cat <<EOF",
                  '$(cat "$CLAUDE_PLUGIN_ROOT/scripts/sub.sh")',
                  "`cat $CLAUDE_PLUGIN_ROOT/scripts/tick.sh`",
                  "$CLAUDE_PLUGIN_ROOT/scripts/text.sh ${HOME:-$CLAUDE_PLUGIN_ROOT/scripts/default.sh}",
                  "EOF",
                  "cat <<'EOF'",
                  '$(cat "$CLAUDE_PLUGIN_ROOT/scripts/literal.sh")',
                  "EOF",
                ].join("\n"),
              ),
            ],
          },
        ],
      },
    });

    expect(hookCommandPaths(json).map(({ path }) => path)).toEqual([
      "/scripts/sub.sh",
      "/scripts/tick.sh",
      "/scripts/text.sh",
      "/scripts/default.sh",
    ]);
  });

  test("strips only tabs before a <<- delimiter, as the shell does", () => {
    const json = JSON.stringify({
      hooks: {
        SessionStart: [
          {
            hooks: [
              commandHook(
                [
                  "cat <<-EOF",
                  "    EOF",
                  "It's in ${CLAUDE_PLUGIN_ROOT}/README.md.",
                  "\tEOF",
                  "cat ${CLAUDE_PLUGIN_ROOT}/after.md",
                ].join("\n"),
              ),
            ],
          },
        ],
      },
    });

    expect(hookCommandPaths(json).map(({ path }) => path)).toEqual([
      "/README.md",
      "/after.md",
    ]);
  });
});

describe("installedPlugin under an ignored link", () => {
  test("skips a tracked file under a folder since replaced by an ignored link", async () => {
    const root = await gitRepo({
      ".gitignore": "",
      "docs/guide.md": "",
      "other/guide.md": "",
    });

    Bun.spawnSync(["git", "add", "."], { cwd: root });
    await rm(join(root, "docs"), { recursive: true });
    await symlink("other", join(root, "docs"));
    await Bun.write(join(root, ".gitignore"), "docs\n");

    try {
      expect([...installedPlugin(root).files]).toEqual([
        ".gitignore",
        "other/guide.md",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("validatePlugin under a link", () => {
  test("reads no file through a folder since replaced by a link", async () => {
    const root = await gitRepo({
      "docs/guide.md": "[a](gone.md)\n",
      "other/guide.md": "",
    });

    Bun.spawnSync(["git", "add", "."], { cwd: root });
    await rm(join(root, "docs"), { recursive: true });
    await symlink("other", join(root, "docs"));
    await Bun.write(join(root, "other/guide.md"), "[a](../gone.md)\n");

    try {
      const plugin = installedPlugin(root);

      expect([...plugin.files]).toEqual(["docs", "other/guide.md"]);
      expect(
        (await validatePlugin(root)).problems.map(({ path }) => path),
      ).toEqual(["docs", "other/guide.md"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("variablePathProblems", () => {
  const PLUGIN = {
    "plugin/skills/demo/SKILL.md": "",
    "plugin/skills/demo/scripts/run.sh": "",
    "plugin/skills/other/SKILL.md": "",
    "plugin/references/guide.md": "",
    "shared/notes.md": "",
  };

  test("reads a component's Markdown in any case, in a folder named as written", async () => {
    const repository = await gitRepo(PLUGIN);

    try {
      const plugin = installedPlugin(join(repository, "plugin"));
      const problemPaths = (file: string, markdown: string) =>
        variablePathProblems(plugin, file, markdown).map(({ path }) => path);

      expect(
        problemPaths("agents/notes.MD", "Read ${CLAUDE_PLUGIN_ROOT}/gone.md."),
      ).toEqual(["agents/notes.MD"]);
      expect(
        problemPaths("Agents/notes.md", "Read ${CLAUDE_PLUGIN_ROOT}/gone.md."),
      ).toEqual([]);
      expect(
        problemPaths(
          "skills/demo/skill.md",
          "Run ${CLAUDE_SKILL_DIR}/gone.sh.",
        ),
      ).toEqual(["skills/demo/skill.md"]);
      expect(
        problemPaths(
          "Skills/demo/SKILL.md",
          "Run ${CLAUDE_SKILL_DIR}/gone.sh.",
        ),
      ).toEqual([]);
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  test("accepts the paths the installed plugin holds", async () => {
    const repository = await gitRepo(PLUGIN);

    try {
      const markdown = [
        "Read ${CLAUDE_PLUGIN_ROOT}/references/guide.md, then run `${CLAUDE_SKILL_DIR}/scripts/run.sh`.",
        "Any of ${CLAUDE_PLUGIN_ROOT}/references/*.md, or ${CLAUDE_PLUGIN_ROOT}/skills/<name>/SKILL.md.",
        "The folders ${CLAUDE_PLUGIN_ROOT}/references/ and ${CLAUDE_SKILL_DIR}/scripts/.",
      ].join("\n");

      expect(
        variablePathProblems(
          installedPlugin(join(repository, "plugin")),
          "skills/demo/SKILL.md",
          markdown,
        ),
      ).toEqual([]);
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  test("names a problem once when two readings find it", async () => {
    const repository = await gitRepo(PLUGIN);

    try {
      const markdown = [
        "---",
        'description: &gone "${CLAUDE_PLUGIN_ROOT}/gone.md"',
        "hooks:",
        "  PreToolUse:",
        "    - hooks:",
        "        - type: command",
        "          command: *gone",
        "---",
      ].join("\n");

      expect(
        variablePathProblems(
          installedPlugin(join(repository, "plugin")),
          "skills/demo/SKILL.md",
          markdown,
        ),
      ).toEqual([
        {
          path: "skills/demo/SKILL.md",
          line: 2,
          message:
            "names ${CLAUDE_PLUGIN_ROOT}/gone.md, which does not exist. Fix the path or remove it.",
        },
      ]);
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  test("names each path the installed plugin does not hold, code included", async () => {
    const repository = await gitRepo(PLUGIN);
    const path = "skills/demo/SKILL.md";

    try {
      const markdown = [
        "Read ${CLAUDE_PLUGIN_ROOT}/references/gone.md.",
        "Read ${CLAUDE_PLUGIN_ROOT}/../shared/notes.md.",
        "Run ${CLAUDE_SKILL_DIR}/scripts/gone.sh.",
        "Read ${CLAUDE_SKILL_DIR}/../../references/guide.md.",
        "Read ${CLAUDE_SKILL_DIR}/../../../shared/notes.md.",
        "Any of ${CLAUDE_PLUGIN_ROOT}/gone/*.md.",
        "```bash",
        "bun ${CLAUDE_PLUGIN_ROOT}/scripts/gone.ts",
        "```",
      ].join("\n");
      const outside =
        "which is outside the plugin. An installed plugin holds only the files under its root, so move the file in.";
      const missing = "which does not exist. Fix the path or remove it.";

      expect(
        variablePathProblems(
          installedPlugin(join(repository, "plugin")),
          path,
          markdown,
        ),
      ).toEqual([
        {
          path,
          line: 1,
          message: `names \${CLAUDE_PLUGIN_ROOT}/references/gone.md, ${missing}`,
        },
        {
          path,
          line: 2,
          message: `names \${CLAUDE_PLUGIN_ROOT}/../shared/notes.md, ${outside}`,
        },
        {
          path,
          line: 3,
          message: `names \${CLAUDE_SKILL_DIR}/scripts/gone.sh, ${missing}`,
        },
        {
          path,
          line: 4,
          message:
            "names ${CLAUDE_SKILL_DIR}/../../references/guide.md, which is outside the skill's folder. Name a file elsewhere in the plugin from its root, as ${CLAUDE_PLUGIN_ROOT}/references/guide.md.",
        },
        {
          path,
          line: 5,
          message: `names \${CLAUDE_SKILL_DIR}/../../../shared/notes.md, ${outside}`,
        },
        {
          path,
          line: 6,
          message: `names \${CLAUDE_PLUGIN_ROOT}/gone/*.md, ${missing}`,
        },
        {
          path,
          line: 8,
          message: `names \${CLAUDE_PLUGIN_ROOT}/scripts/gone.ts, ${missing}`,
        },
      ]);
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  test("walks a path in text or code as a command opens it, and resolves a link as a URL", async () => {
    const repository = await gitRepo(PLUGIN);
    const path = "skills/demo/SKILL.md";

    try {
      expect(
        variablePathProblems(
          installedPlugin(join(repository, "plugin")),
          path,
          [
            "Read ${CLAUDE_PLUGIN_ROOT}/gone/../references/guide.md.",
            "Read ${CLAUDE_PLUGIN_ROOT}/../plugin/references/guide.md.",
            "Run ${CLAUDE_SKILL_DIR}/scripts/../scripts/run.sh.",
            "Read ${CLAUDE_PLUGIN_ROOT}/references/guide.md/../guide.md.",
            '`cat "${CLAUDE_PLUGIN_ROOT}/references"/gone.md`',
            "See [the guide](${CLAUDE_PLUGIN_ROOT}/gone/../references/guide.md).",
            "See [a list](${CLAUDE_PLUGIN_ROOT}/references/list%5B1%5D.md).",
            "Read ${CLAUDE_PLUGIN_ROOT}/references/guide.md/more.md.",
            "List ${CLAUDE_PLUGIN_ROOT}/references/guide.md/. here.",
            "Read ${CLAUDE_PLUGIN_ROOT}/$subdir/../../README.md.",
            "See [a folder](${CLAUDE_PLUGIN_ROOT}/references/guide.md/.).",
            "See [back in](${CLAUDE_PLUGIN_ROOT}/../plugin/references/guide.md).",
          ].join("\n"),
        ),
      ).toEqual([
        {
          path,
          line: 1,
          message:
            "names ${CLAUDE_PLUGIN_ROOT}/gone/../references/guide.md, which does not exist. Fix the path or remove it.",
        },
        {
          path,
          line: 2,
          message:
            "names ${CLAUDE_PLUGIN_ROOT}/../plugin/references/guide.md, which is outside the plugin. An installed plugin holds only the files under its root, so move the file in.",
        },
        {
          path,
          line: 4,
          message:
            "names ${CLAUDE_PLUGIN_ROOT}/references/guide.md/../guide.md, which does not exist. Fix the path or remove it.",
        },
        {
          path,
          line: 5,
          message:
            "names ${CLAUDE_PLUGIN_ROOT}/references/gone.md, which does not exist. Fix the path or remove it.",
        },
        {
          path,
          line: 7,
          message:
            "names ${CLAUDE_PLUGIN_ROOT}/references/list[1].md, which does not exist. Fix the path or remove it.",
        },
        {
          path,
          line: 8,
          message:
            "names ${CLAUDE_PLUGIN_ROOT}/references/guide.md/more.md, which does not exist. Fix the path or remove it.",
        },
        {
          path,
          line: 9,
          message:
            "names ${CLAUDE_PLUGIN_ROOT}/references/guide.md/., which does not exist. Fix the path or remove it.",
        },
        {
          path,
          line: 11,
          message:
            "names ${CLAUDE_PLUGIN_ROOT}/references/guide.md/., which does not exist. Fix the path or remove it.",
        },
        {
          path,
          line: 12,
          message:
            "names ${CLAUDE_PLUGIN_ROOT}/../plugin/references/guide.md, which is outside the plugin. An installed plugin holds only the files under its root, so move the file in.",
        },
      ]);
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  test("reads ${CLAUDE_SKILL_DIR} in a SKILL.md only", async () => {
    const repository = await gitRepo(PLUGIN);

    try {
      expect(
        variablePathProblems(
          installedPlugin(join(repository, "plugin")),
          "agents/reviewer.md",
          "Read ${CLAUDE_SKILL_DIR}/gone.md and ${CLAUDE_PLUGIN_ROOT}/gone.md.",
        ),
      ).toEqual([
        {
          path: "agents/reviewer.md",
          line: 1,
          message:
            "names ${CLAUDE_PLUGIN_ROOT}/gone.md, which does not exist. Fix the path or remove it.",
        },
      ]);
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  test("names a path git leaves out of the plugin", async () => {
    const repository = await gitRepo({
      ...PLUGIN,
      "plugin/.gitignore": "*.local.md\n",
      "plugin/references/notes.local.md": "",
    });

    try {
      expect(
        variablePathProblems(
          installedPlugin(join(repository, "plugin")),
          "commands/release.md",
          "Read ${CLAUDE_PLUGIN_ROOT}/references/notes.local.md.",
        ),
      ).toEqual([
        {
          path: "commands/release.md",
          line: 1,
          message:
            "names ${CLAUDE_PLUGIN_ROOT}/references/notes.local.md, which git leaves out of the plugin. Commit the file, fix the path or remove it.",
        },
      ]);
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });
});

function marketplaceJson(
  plugins: Record<string, unknown>[],
  metadata = {},
): string {
  return JSON.stringify({ name: "acme", metadata, plugins });
}

function notAtRoot(source: string, name: string): string {
  return `lists ${source} as the source of ${name}. Fleet checks read the plugin at the repository root only, so move the plugin there or give it its own repository.`;
}

describe("marketplaceProblems", () => {
  test("accepts the plugin at the repository root and plugins elsewhere", () => {
    expect(
      marketplaceProblems(
        marketplaceJson([
          { name: "root", source: "./" },
          { name: "dot", source: "." },
          { name: "remote", source: { source: "github", repo: "acme/demo" } },
        ]),
      ),
    ).toEqual([]);
  });

  test("holds each entry to the plugin.json rules, and flags a command source", () => {
    expect(
      marketplaceProblems(
        marketplaceJson([
          { name: "root", source: "./", strict: false, skills: ["./extra/"] },
          {
            name: "remote",
            source: { source: "github", repo: "acme/demo" },
            version: "1.0.0",
          },
          { name: "built", source: { source: "command", command: "make" } },
        ]),
      ),
    ).toEqual([
      "sets skills for root. Remove it and keep skills in the default skills/ folder, the only one the fleet checks read.",
      'sets version for remote to "1.0.0". Remove it: fleet plugins leave version out, so each merge to main reaches users.',
      "lists a command as the source of built. Fleet checks cannot read a plugin a command supplies, so list it by repository.",
    ]);
  });

  test("flags a local plugin in another folder", () => {
    expect(
      marketplaceProblems(
        marketplaceJson(
          [
            { name: "nested", source: "./plugins/demo" },
            { name: "named", source: "demo" },
            { name: "outside", source: "./../demo" },
            { name: "back in", source: `./../${basename(process.cwd())}` },
            { name: "dotted", source: "./." },
          ],
          { pluginRoot: "./plugins" },
        ),
      ),
    ).toEqual([
      notAtRoot("./plugins/demo", "nested"),
      notAtRoot("demo", "named"),
      notAtRoot("./../demo", "outside"),
      notAtRoot(`./../${basename(process.cwd())}`, "back in"),
      notAtRoot("./.", "dotted"),
    ]);
  });

  test("leaves a file that does not parse to validate-json", () => {
    expect(marketplaceProblems("{")).toEqual([]);
  });
});

describe("manifestProblems", () => {
  test("accepts a manifest without a version", () => {
    expect(manifestProblems('{"name": "demo"}')).toEqual([]);
  });

  test("flags a version", () => {
    expect(manifestProblems('{"name": "demo", "version": "1.0.0"}')).toEqual([
      'sets version to "1.0.0". Remove it: fleet plugins leave version out, so each merge to main reaches users.',
    ]);
  });

  test("leaves a file that does not parse to validate-json", () => {
    expect(manifestProblems("{")).toEqual([]);
  });

  test("flags a component folder or hooks file other than the default", () => {
    expect(
      manifestProblems(
        '{"name": "demo", "skills": ["./extra/"], "agents": ["./a.md"], "commands": "./c/", "hooks": "./more.json"}',
      ),
    ).toEqual([
      "sets skills. Remove it and keep skills in the default skills/ folder, the only one the fleet checks read.",
      "sets agents. Remove it and keep agents in the default agents/ folder, the only one the fleet checks read.",
      "sets commands. Remove it and keep commands in the default commands/ folder, the only one the fleet checks read.",
      "sets hooks. Remove it and keep hooks in hooks/hooks.json, the only one the fleet checks read.",
    ]);
  });
});

describe("linkTargets", () => {
  test("names the line of each link and skips a link in a code fence", () => {
    const markdown = [
      "# Guide",
      "",
      "```md",
      "[fenced](gone.md)",
      "```",
      "",
      "See [the guide](gone.md).",
      "",
      "> Quoted [link](quoted.md).",
      "",
      "Then ![a logo](",
      "  img/logo.png) and [a reference][ref].",
      "",
      "[ref]: refs/target.md",
    ].join("\n");

    expect(linkTargets(markdown)).toEqual([
      { target: "gone.md", line: 7 },
      { target: "quoted.md", line: 9 },
      { target: "img/logo.png", line: 11 },
      { target: "refs/target.md", line: 14 },
    ]);
  });

  test("names the definition line of a reference link used before it", () => {
    expect(
      linkTargets("[ref]: first.md\n\nUse [it][ref], then [this](first.md)."),
    ).toEqual([
      { target: "first.md", line: 1 },
      { target: "first.md", line: 3 },
    ]);
  });

  test("names the inline link, never an unused definition with the same path before it", () => {
    expect(
      linkTargets("[unused]: missing.md\n\n[broken](missing.md)\n"),
    ).toEqual([{ target: "missing.md", line: 3 }]);
  });

  test("names the definition a reference link uses, never an unused one before it", () => {
    expect(
      linkTargets("[unused]: missing.md\n[used]: missing.md\n\n[link][used]\n"),
    ).toEqual([{ target: "missing.md", line: 2 }]);
  });

  test("skips an escaped bracket that only looks like a link", () => {
    expect(
      linkTargets(
        "Write \\[example](missing.md) for a link.\n\n[real](missing.md)\n",
      ),
    ).toEqual([{ target: "missing.md", line: 3 }]);
  });

  test("keeps the line of each link after a reference-style badge", () => {
    expect(
      linkTargets(
        "[![CI][badge]](https://example.com/ci)\n\n[badge]: https://example.com/ci.svg\n\nSee [one](one.md).\n",
      ),
    ).toEqual([
      { target: "https://example.com/ci.svg", line: 3 },
      { target: "https://example.com/ci", line: 1 },
      { target: "one.md", line: 5 },
    ]);
  });

  test("locates only the targets it is asked for", () => {
    expect(
      linkTargets("[a](a.md) [b](b.md)\n", (target) => target === "b.md"),
    ).toEqual([
      { target: "a.md", line: undefined },
      { target: "b.md", line: 1 },
    ]);
  });

  test("leaves the line out when the source writes the destination differently", () => {
    expect(linkTargets("See <https://example.com/x>.")).toEqual([
      { target: "https://example.com/x", line: undefined },
    ]);
  });
});

describe("missing links in main", () => {
  test("report the line of each one", async () => {
    const root = await gitRepo({
      "README.md": [
        "# Demo",
        "",
        "```md",
        "[fenced](fenced-gone.md)",
        "```",
        "",
        "See [one](one.md).",
        "",
        "And [two](two.md).",
      ].join("\n"),
    });
    const output = captureOutput();

    try {
      expect(await main(root)).toBe(1);
      expect(output.errors()).toEqual([
        "::error file=README.md,line=7::README.md:7 links to one.md, which does not exist. Fix the path or remove the link.",
        "::error file=README.md,line=9::README.md:9 links to two.md, which does not exist. Fix the path or remove the link.",
      ]);
    } finally {
      output.restore();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("malformed percent escapes", () => {
  test("report a missing link instead of throwing", async () => {
    const root = await gitRepo({ "README.md": "See [50%](docs/50%.md).\n" });
    const output = captureOutput();

    try {
      expect(await main(root)).toBe(1);
      expect(output.errors()).toEqual([
        "::error file=README.md,line=1::README.md:1 links to docs/50%25.md, which does not exist. Fix the path or remove the link.",
      ]);
    } finally {
      output.restore();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("resolve to a file named with a literal percent sign", async () => {
    const root = await gitRepo({
      "README.md": "See [50%](docs/50%.md) and [half](docs/50%25%20off.md).\n",
      "docs/50%.md": "",
      "docs/50% off.md": "",
    });

    try {
      expect(
        brokenLinkTargets(
          installedPlugin(root),
          "README.md",
          "[50%](docs/50%.md) [half](docs/50%25%20off.md)",
        ),
      ).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("validatePlugin", () => {
  test("reads a skill only in the skills folder named as written", async () => {
    const root = await gitRepo({
      ".claude-plugin/plugin.json": '{"name": "demo"}',
      "Skills/upper/SKILL.md": skill("name: other\ndescription: Does it."),
    });

    try {
      expect(await validatePlugin(root)).toEqual({ checked: 2, problems: [] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("checks skills, agents, commands, every Markdown link, the hooks file and the manifests", async () => {
    const root = await gitRepo({
      ".gitignore": "node_modules\n",
      ".claude-plugin/plugin.json": '{"name": "demo", "version": "1.0.0"}',
      ".claude-plugin/marketplace.json":
        '{"name": "acme", "plugins": [{"name": "demo", "source": "./demo"}]}',
      "README.md":
        "See [the skill](skills/demo/SKILL.md), [gone](gone.md) and [out](../out.md).\n",
      "agents/reviewer.md": "Read ${CLAUDE_PLUGIN_ROOT}/gone.md.\n",
      "commands/release.MD": "Run ${CLAUDE_PLUGIN_ROOT}/scripts/gone.sh.\n",
      "docs/notes.md": "Only components name ${CLAUDE_PLUGIN_ROOT}/gone.md.\n",
      "skills/demo/SKILL.md": skill("name: demo\ndescription: Does it."),
      "skills/other/Skill.md": skill("name: demo\ndescription: Does it."),
      "skills/other/reference.md": skill("name: whatever"),
      "hooks/hooks.json":
        '{"hooks": {"Stop": [{"hooks": [{"type": "command", "command": "${CLAUDE_PLUGIN_ROOT}/gone.sh"}]}]}}',
      "node_modules/dep/README.md": "[gone](gone.md)\n",
    });

    await symlink("skills", join(root, "GUIDE.md"));

    try {
      expect(await validatePlugin(root)).toEqual({
        checked: 10,
        problems: [
          {
            path: "GUIDE.md",
            message:
              "is a symbolic link. Fleet plugins ship plain files, so replace it with the file or folder it points to.",
          },
          {
            path: "README.md",
            line: 1,
            message:
              "links to gone.md, which does not exist. Fix the path or remove the link.",
          },
          {
            path: "README.md",
            line: 1,
            message:
              "links to ../out.md, which is outside the plugin. An installed plugin holds only the files under its root, so move the file in or link to its URL.",
          },
          {
            path: "agents/reviewer.md",
            line: 1,
            message:
              "names ${CLAUDE_PLUGIN_ROOT}/gone.md, which does not exist. Fix the path or remove it.",
          },
          {
            path: "commands/release.MD",
            line: 1,
            message:
              "names ${CLAUDE_PLUGIN_ROOT}/scripts/gone.sh, which does not exist. Fix the path or remove it.",
          },
          {
            path: "skills/other/Skill.md",
            message:
              'sets name to "demo". Set it to "other", the name of its directory.',
          },
          {
            path: "hooks/hooks.json",
            line: 1,
            message:
              "names ${CLAUDE_PLUGIN_ROOT}/gone.sh, which does not exist. Fix the path or remove it.",
          },
          {
            path: ".claude-plugin/plugin.json",
            message:
              'sets version to "1.0.0". Remove it: fleet plugins leave version out, so each merge to main reaches users.',
          },
          {
            path: ".claude-plugin/marketplace.json",
            message:
              "lists ./demo as the source of demo. Fleet checks read the plugin at the repository root only, so move the plugin there or give it its own repository.",
          },
        ],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("annotation", () => {
  test("attaches the problem to its file and line", () => {
    expect(
      annotation({
        path: "README.md",
        line: 3,
        message: "links to gone.md.",
      }),
    ).toBe("::error file=README.md,line=3::README.md:3 links to gone.md.");
  });

  test("attaches the problem to its file", () => {
    expect(
      annotation({
        path: "hooks/hooks.json",
        message: "is not a JSON object.",
      }),
    ).toBe(
      "::error file=hooks/hooks.json::hooks/hooks.json is not a JSON object.",
    );
  });

  test("escapes the path and message, so the run reads them as written", () => {
    expect(
      annotation({
        path: "commands/report,final:v2.md",
        line: 1,
        message: "links to 50%.md\nand more.",
      }),
    ).toBe(
      "::error file=commands/report%2Cfinal%3Av2.md,line=1::commands/report,final:v2.md:1 links to 50%25.md%0Aand more.",
    );
  });
});

describe("main", () => {
  test("passes on the hub", async () => {
    const log = spyOn(console, "log").mockImplementation(() => undefined);

    try {
      expect(await main(HUB)).toBe(0);
    } finally {
      log.mockRestore();
    }
  });

  test("fails and reports each problem", async () => {
    const root = await gitRepo({ "skills/demo/SKILL.md": "# Demo\n" });
    const error = spyOn(console, "error").mockImplementation(() => undefined);

    try {
      expect(await main(root)).toBe(1);
      expect(error).toHaveBeenCalledWith(
        "::error file=skills/demo/SKILL.md::skills/demo/SKILL.md has no frontmatter. Start the file with a --- block that sets name and description.",
      );
    } finally {
      error.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });
});
