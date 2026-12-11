import { describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import {
  isMissingVersion,
  main,
  reportProblems,
} from "./claude-plugin-validate";
import { captureOutput, gitRepo } from "./test-support";

const MISSING_VERSION = {
  path: "version",
  message:
    'No version specified. Consider adding a version following semver (e.g., "1.0.0")',
  code: null,
};

interface Finding {
  path: string;
  message: string;
}

/** One file of a `claude plugin validate --json` report. */
function validated(
  file: string,
  type: string,
  { errors = [], warnings = [] }: { errors?: Finding[]; warnings?: Finding[] },
) {
  return { file, type, errors, warnings, notes: [], gatingHooks: [] };
}

/** A report as Claude Code prints it for a plugin at this root. */
function pluginReport(
  root: string,
  contents: ReturnType<typeof validated>[] = [],
  manifestWarnings: Finding[] = [MISSING_VERSION],
) {
  const resolved = realpathSync(root);
  const manifest = join(resolved, ".claude-plugin/plugin.json");

  return {
    success: true,
    strict: false,
    target: manifest,
    manifest: validated(manifest, "plugin", { warnings: manifestWarnings }),
    contents,
    advice: [],
  };
}

describe("isMissingVersion", () => {
  const plugin = validated("/acme/.claude-plugin/plugin.json", "plugin", {});
  const marketplace = validated(
    "/acme/.claude-plugin/marketplace.json",
    "marketplace",
    {},
  );

  test("accepts the missing version of a plugin", () => {
    expect(isMissingVersion(plugin, MISSING_VERSION)).toBe(true);
  });

  test("rejects another warning about the version", () => {
    expect(
      isMissingVersion(plugin, { path: "version", message: "Not semver." }),
    ).toBe(false);
  });

  test("accepts the missing version of a local plugin a marketplace lists", () => {
    expect(
      isMissingVersion(marketplace, {
        ...MISSING_VERSION,
        path: "plugins[0] plugin.json → version",
      }),
    ).toBe(true);
  });

  test("rejects a warning on another file type or field", () => {
    expect(isMissingVersion(marketplace, MISSING_VERSION)).toBe(false);
    expect(
      isMissingVersion(marketplace, {
        ...MISSING_VERSION,
        path: "plugins[0] plugin.json → description",
      }),
    ).toBe(false);
  });
});

describe("reportProblems", () => {
  test("accepts a fleet plugin whose only warning is the missing version", () => {
    expect(reportProblems(pluginReport(tmpdir()), tmpdir())).toEqual([]);
  });

  test("names every other error and warning, in the manifest and the contents", async () => {
    const root = await gitRepo({});
    const resolved = realpathSync(root);

    try {
      const report = pluginReport(
        root,
        [
          validated(join(resolved, "commands/release.md"), "command", {
            errors: [
              {
                path: "allowed-tools",
                message: "allowed-tools must be a string.",
              },
            ],
          }),
          validated(join(resolved, "hooks/hooks.json"), "hooks", {
            warnings: [{ path: "", message: "Unknown hook event." }],
          }),
        ],
        [MISSING_VERSION, { path: "bogus", message: "Unknown field 'bogus'." }],
      );

      expect(reportProblems(report, root)).toEqual([
        {
          path: ".claude-plugin/plugin.json",
          message: "warning in bogus: Unknown field 'bogus'.",
        },
        {
          path: "commands/release.md",
          message: "error in allowed-tools: allowed-tools must be a string.",
        },
        { path: "hooks/hooks.json", message: "warning: Unknown hook event." },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("reads a report without a manifest, and keeps a path outside the root whole", () => {
    expect(
      reportProblems(
        {
          manifest: null,
          contents: [
            validated("/elsewhere/agents/reviewer.md", "agent", {
              warnings: [{ path: "description", message: "No description." }],
            }),
          ],
        },
        tmpdir(),
      ),
    ).toEqual([
      {
        path: "/elsewhere/agents/reviewer.md",
        message: "warning in description: No description.",
      },
    ]);
  });

  test.each<[string, unknown, string]>([
    ["a report without contents", {}, "The report has no contents list."],
    [
      "a file without its lists",
      { manifest: { file: "/acme/plugin.json" }, contents: [] },
      "The report lists a file without a file path, a type, and lists of errors and warnings",
    ],
  ])("throws on %s", (_name, report, message) => {
    expect(() => reportProblems(report, tmpdir())).toThrow(message);
  });
});

/**
 * A stand-in for the Claude Code binary that prints this output, exits
 * with this code and records its arguments in the file args.
 */
async function fakeClaude(output: string, exitCode: number) {
  const directory = await mkdtemp(join(tmpdir(), "fake-claude-"));
  const claude = join(directory, "claude");

  await Bun.write(join(directory, "output"), output);
  await Bun.write(
    claude,
    `#!/bin/sh\necho "$@" > "${directory}/args"\ncat "${directory}/output"\nexit ${exitCode}\n`,
  );
  await chmod(claude, 0o755);

  return {
    claude,
    args: async () => (await Bun.file(join(directory, "args")).text()).trim(),
    remove: () => rm(directory, { recursive: true, force: true }),
  };
}

describe("main", () => {
  test("passes when the only warning is the missing version", async () => {
    const root = await gitRepo({});
    const fake = await fakeClaude(JSON.stringify(pluginReport(root)), 0);
    const output = captureOutput();

    try {
      expect(main(fake.claude, root)).toBe(0);
      expect(await fake.args()).toBe("plugin validate --json .");
      expect(output.logged()).toEqual([
        "claude plugin validate reports no error and no warning beyond a plugin.json without a version",
      ]);
    } finally {
      output.restore();
      await fake.remove();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("runs a relative binary path from the caller's directory, not the repository", async () => {
    const root = await gitRepo({});
    const fake = await fakeClaude(JSON.stringify(pluginReport(root)), 0);
    const output = captureOutput();

    try {
      expect(main(relative(process.cwd(), fake.claude), root)).toBe(0);
    } finally {
      output.restore();
      await fake.remove();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("fails on a warning and attaches it to its file", async () => {
    const root = await gitRepo({});
    const fake = await fakeClaude(
      JSON.stringify(
        pluginReport(root, [], [{ path: "bogus", message: "Unknown field." }]),
      ),
      0,
    );
    const output = captureOutput();

    try {
      expect(main(fake.claude, root)).toBe(1);
      expect(output.errors()).toEqual([
        "::error file=.claude-plugin/plugin.json::.claude-plugin/plugin.json warning in bogus: Unknown field.",
        "The fleet fails on every error and warning of claude plugin validate, except a plugin.json without a version.",
      ]);
    } finally {
      output.restore();
      await fake.remove();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("fails when claude plugin validate fails without naming an error", async () => {
    const root = await gitRepo({});
    const fake = await fakeClaude(JSON.stringify(pluginReport(root)), 1);
    const output = captureOutput();

    try {
      expect(main(fake.claude, root)).toBe(1);
      expect(output.errors()[0]).toStartWith(
        "::error::claude plugin validate exited with code 1 and reported no error",
      );
    } finally {
      output.restore();
      await fake.remove();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("fails on output that is not a JSON report", async () => {
    const root = await gitRepo({});
    const fake = await fakeClaude("Validation failed\n", 1);
    const output = captureOutput();

    try {
      expect(main(fake.claude, root)).toBe(1);
      expect(output.errors()[0]).toStartWith(
        "::error::Unable to read the report of claude plugin validate --json (exit code 1): ",
      );
    } finally {
      output.restore();
      await fake.remove();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("fails without the path to Claude Code", () => {
    const output = captureOutput();

    try {
      expect(main(undefined)).toBe(1);
      expect(output.errors()).toEqual([
        "::error::Pass the path to the Claude Code binary: bun scripts/claude-plugin-validate.ts <claude> [repository]",
      ]);
    } finally {
      output.restore();
    }
  });
});
