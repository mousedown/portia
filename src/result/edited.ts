import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import picomatch from "picomatch";
import type { Sibling } from "./ripples";

/** A path as a glob that matches only itself. */
const literal = (path: string) => path.replace(/[*?[\]{}()!+@\\]/g, "\\$&");

/** The files a child's worktree has changed since it left the base, committed or not; null when unknown. */
export type ChangedFiles = (
	dir: string,
	key: string,
	base: string,
) => string[] | null;

/**
 * A running sibling collides only on the files of its touches it has changed: one it owns but has not
 * edited is free to land, and if the sibling edits it later it rebases onto what landed. When its
 * worktree can't be read, every file of its touches still counts.
 */
export function editedTouches(
	dir: string,
	sibling: Sibling,
	base: string,
	changed: ChangedFiles = worktreeChanges,
): Sibling {
	const files = sibling.touches.length ? changed(dir, sibling.key, base) : null;
	if (!files) return sibling;
	const has = picomatch(sibling.touches, { dot: true });
	return { ...sibling, touches: files.filter((f) => has(f)).map(literal) };
}

const worktreeChanges: ChangedFiles = (dir, key, base) => {
	const env = join(dir, `env-${key}.json`);
	if (!existsSync(env)) return null;
	try {
		const { worktree } = JSON.parse(readFileSync(env, "utf8")) as {
			worktree?: string;
		};
		if (!worktree || !existsSync(worktree)) return null;
		const git = (...args: string[]) =>
			execFileSync("git", args, {
				cwd: worktree,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			});
		const from = git("merge-base", `origin/${base}`, "HEAD").trim();
		const files = [
			...git("diff", "--name-only", from).split("\n"),
			...git("ls-files", "--others", "--exclude-standard").split("\n"),
		];
		return [...new Set(files.filter(Boolean))];
	} catch {
		return null;
	}
};
