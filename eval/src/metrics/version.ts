import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Which Portia and which Claude Code a run used. `portia version` prints a constant, so
 * the checkout's commit is the identity: PORTIA_CHECKOUT, else the directory the `portia`
 * binary is linked from. A result without a sha cannot be compared across versions.
 *
 * `executable` is the `portia` the run's sessions actually call, from PATH, and the commit
 * of the checkout it is linked from. It can differ from the recorded checkout (an installed
 * copy on a shared machine, hot-patched), and a run whose executable is not the recorded
 * commit, clean, is never counted in release figures.
 */
export interface PortiaVersion {
	checkout?: string;
	sha?: string;
	describe?: string;
	dirty?: boolean;
	executable?: PortiaExecutable;
}
export interface PortiaExecutable {
	/** Where `portia` resolves on PATH, links followed. */
	path?: string;
	checkout?: string;
	sha?: string;
	dirty?: boolean;
}

export async function portiaVersion(): Promise<PortiaVersion> {
	const executable = await portiaExecutable();
	const checkout = process.env.PORTIA_CHECKOUT ?? executable.checkout;
	if (!checkout) return {};
	return {
		checkout,
		...(await commitOf(checkout)),
		...(executable.path ? { executable } : {}),
	};
}

/** The `portia` on PATH, and the commit of the checkout it is linked from. */
export async function portiaExecutable(): Promise<PortiaExecutable> {
	const which = await out(["sh", "-c", "command -v portia"]);
	if (!which) return {};
	let path: string;
	try {
		path = realpathSync(which);
	} catch {
		return {};
	}
	const checkout = checkoutAbove(dirname(path));
	if (!checkout) return { path };
	const { sha, dirty } = await commitOf(checkout);
	return { path, checkout, ...(sha ? { sha, dirty } : {}) };
}

/** `checkout`'s HEAD, how git describes it, and whether its tree has changes. */
async function commitOf(
	checkout: string,
): Promise<{ sha?: string; describe?: string; dirty?: boolean }> {
	const sha = await out(["git", "-C", checkout, "rev-parse", "HEAD"]);
	if (!sha) return {};
	const describe = await out([
		"git",
		"-C",
		checkout,
		"describe",
		"--always",
		"--dirty",
		"--tags",
	]);
	return { sha, describe, dirty: describe?.endsWith("-dirty") ?? false };
}

export async function claudeVersion(): Promise<string | undefined> {
	return out(["claude", "--version"]);
}

/** The git checkout a linked binary lives in, walking up from its real directory. */
function checkoutAbove(start: string): string | undefined {
	let dir = start;
	for (let i = 0; i < 8; i++) {
		if (existsSync(join(dir, ".git"))) return dir;
		const up = dirname(dir);
		if (up === dir) break;
		dir = up;
	}
	return undefined;
}

async function out(cmd: string[]): Promise<string | undefined> {
	try {
		// The environment as it is now: Bun.spawn otherwise takes it as the process started.
		const p = Bun.spawn(cmd, {
			stdout: "pipe",
			stderr: "ignore",
			env: { ...process.env },
		});
		const [text, code] = await Promise.all([
			new Response(p.stdout).text(),
			p.exited,
		]);
		return code === 0 && text.trim() ? text.trim() : undefined;
	} catch {
		return undefined;
	}
}
