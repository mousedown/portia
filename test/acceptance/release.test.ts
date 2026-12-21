// PORTIA-71: Portia publishes releases, and other tools can tell which version is
// installed and whether it is a release.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import pkg from "../../package.json" with { type: "json" };

const ROOT = join(import.meta.dirname, "../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
interface Manifest {
	version?: string;
	plugins?: { version: string }[];
}
const versionOf = (p: string, pick: (j: Manifest) => string | undefined) =>
	pick(JSON.parse(read(p)) as Manifest);

/** Run the real `portia` binary from a checkout, as an installed copy would. */
const portia = (checkout: string, ...args: string[]) => {
	const r = spawnSync("bun", [join(checkout, "src/cli/main.ts"), ...args], {
		cwd: tmpdir(),
		encoding: "utf8",
		timeout: 20_000,
	});
	expect(r.status, r.stderr).toBe(0);
	return r.stdout;
};

/** A fresh clone of this checkout's HEAD, as the install script makes one. */
const cloneHead = () => {
	const dir = join(mkdtempSync(join(tmpdir(), "portia-release-")), "portia");
	execFileSync("git", [
		"clone",
		"--quiet",
		"--no-local",
		"--no-tags",
		ROOT,
		dir,
	]);
	execFileSync("git", [
		"-C",
		dir,
		"checkout",
		"--quiet",
		"--detach",
		execFileSync("git", ["-C", ROOT, "rev-parse", "HEAD"], {
			encoding: "utf8",
		}).trim(),
	]);
	symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
	const git = (...a: string[]) =>
		execFileSync("git", ["-C", dir, ...a], { encoding: "utf8" }).trim();
	return { dir, git };
};

describe("portia version", () => {
	it("keeps plain `portia version` as `portia <version>`", () => {
		expect(portia(ROOT, "version")).toBe(`portia ${pkg.version}\n`);
	});

	it("gives the version, commit and release flag as one line of JSON", () => {
		const out = portia(ROOT, "version", "--json");
		expect(out.trim().split("\n")).toHaveLength(1);
		const info = JSON.parse(out);
		expect(Object.keys(info).sort()).toEqual(["commit", "release", "version"]);
		expect(info.version).toBe(pkg.version);
		expect(info.commit).toBe(
			execFileSync("git", ["-C", ROOT, "rev-parse", "HEAD"], {
				encoding: "utf8",
			}).trim(),
		);
		expect(typeof info.release).toBe("boolean");
	});

	it("tells an untagged install from one at the release tag", () => {
		const { dir, git } = cloneHead();
		const before = JSON.parse(portia(dir, "version", "--json"));
		expect(before).toEqual({
			version: pkg.version,
			commit: git("rev-parse", "HEAD"),
			release: false,
		});
		git("tag", `v${pkg.version}`);
		const after = JSON.parse(portia(dir, "version", "--json"));
		expect(after).toEqual({ ...before, release: true });
	});

	it("is no release when HEAD carries a different version's tag", () => {
		const { dir, git } = cloneHead();
		git("tag", "v9.9.9");
		expect(JSON.parse(portia(dir, "version", "--json")).release).toBe(false);
	});
});

describe("the release", () => {
	it("has plain-words notes for the version every manifest declares", () => {
		const declared = [
			versionOf("package.json", (j) => j.version),
			versionOf("plugin/.claude-plugin/plugin.json", (j) => j.version),
			versionOf(
				".claude-plugin/marketplace.json",
				(j) => j.plugins?.[0]?.version,
			),
		];
		expect(new Set(declared)).toEqual(new Set([pkg.version]));
		const notes = `release-notes/v${pkg.version}.md`;
		expect(existsSync(join(ROOT, notes))).toBe(true);
		expect(read(notes).trim().length).toBeGreaterThan(100);
	});

	it("publishes the GitHub release with the committed notes file", () => {
		const wf = read(".github/workflows/release.yml");
		expect(wf).toMatch(/release-notes\/\$GITHUB_REF_NAME\.md/);
		expect(wf).toMatch(/gh release create[^\n]*--notes-file/);
	});

	it("documents version --json and when to make a release", () => {
		const doc = read("docs/reference.md");
		expect(doc).toContain("`portia version --json`");
		expect(doc).toMatch(/When to release/);
		expect(doc).toContain("release-notes/v<version>.md");
	});
});
