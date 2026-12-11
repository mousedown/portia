import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pkg from "../../package.json" with { type: "json" };

/**
 * This code's version and commit, `v0.1.0 cc5400f`, or the version alone when it is not a
 * git checkout, as with a package install. The version stays put between releases, so
 * the commit is what tells one build from another.
 */
export function buildLabel(
	root = join(dirname(fileURLToPath(import.meta.url)), "../.."),
): string {
	const version = `v${pkg.version}`;
	const git = spawnSync("git", ["-C", root, "rev-parse", "--short", "HEAD"], {
		encoding: "utf8",
		timeout: 2000,
	});
	const commit = git.status === 0 ? git.stdout.trim() : "";
	return commit ? `${version} ${commit}` : version;
}

export interface BuildInfo {
	version: string;
	/** The full commit hash, or null when this is not a git checkout. */
	commit: string | null;
	/** True when HEAD carries the tag `v<version>`, so this is a published release. */
	release: boolean;
}

/** The version, commit and whether this is a release, for tools that compare installs. */
export function buildInfo(
	root = join(dirname(fileURLToPath(import.meta.url)), "../.."),
): BuildInfo {
	const git = (...args: string[]) => {
		const r = spawnSync("git", ["-C", root, ...args], {
			encoding: "utf8",
			timeout: 2000,
		});
		return r.status === 0 ? r.stdout.trim() : "";
	};
	const commit = git("rev-parse", "HEAD") || null;
	const tags = commit ? git("tag", "--points-at", "HEAD").split("\n") : [];
	return {
		version: pkg.version,
		commit,
		release: tags.includes(`v${pkg.version}`),
	};
}
