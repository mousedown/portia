import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import pkg from "../../package.json" with { type: "json" };
import { buildInfo, buildLabel } from "../../src/core/build";

it("names the version and the commit in a git checkout", () => {
	const repo = join(import.meta.dirname, "../..");
	expect(buildLabel(repo)).toMatch(
		new RegExp(`^v${pkg.version.replaceAll(".", "\\.")} [0-9a-f]{7,}$`),
	);
});
it("names the version alone outside one", () => {
	const dir = mkdtempSync(join(tmpdir(), "portia-build-"));
	expect(buildLabel(dir)).toBe(`v${pkg.version}`);
});

describe("buildInfo", () => {
	const repo = () => {
		const dir = mkdtempSync(join(tmpdir(), "portia-build-"));
		const git = (...a: string[]) =>
			execFileSync("git", ["-C", dir, ...a], { encoding: "utf8" }).trim();
		git("init", "-q");
		git(
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@t",
			"commit",
			"-q",
			"--allow-empty",
			"-m",
			"one",
		);
		return { dir, git };
	};
	it("is not a release when HEAD carries no version tag", () => {
		const { dir, git } = repo();
		expect(buildInfo(dir)).toEqual({
			version: pkg.version,
			commit: git("rev-parse", "HEAD"),
			release: false,
		});
	});
	it("is a release when HEAD carries the tag v<version>", () => {
		const { dir, git } = repo();
		git("tag", `v${pkg.version}`);
		expect(buildInfo(dir).release).toBe(true);
	});
	it("has no commit and is no release outside a git checkout", () => {
		const dir = mkdtempSync(join(tmpdir(), "portia-build-"));
		expect(buildInfo(dir)).toEqual({
			version: pkg.version,
			commit: null,
			release: false,
		});
	});
});
