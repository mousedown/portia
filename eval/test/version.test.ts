import { afterEach, expect, it } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { portiaVersion } from "../src/metrics/version";

const saved = { path: process.env.PATH, checkout: process.env.PORTIA_CHECKOUT };
afterEach(() => {
	process.env.PATH = saved.path;
	if (saved.checkout === undefined) delete process.env.PORTIA_CHECKOUT;
	else process.env.PORTIA_CHECKOUT = saved.checkout;
});

/** A git checkout holding a `portia` entry point, at a commit of its own. */
function checkout(name: string): { dir: string; sha: string } {
	const dir = join(mkdtempSync(join(tmpdir(), "eval-version-")), name);
	mkdirSync(join(dir, "src/cli"), { recursive: true });
	writeFileSync(join(dir, "src/cli/main.ts"), `// ${name}\n`);
	chmodSync(join(dir, "src/cli/main.ts"), 0o755);
	const git = (...args: string[]) =>
		Bun.spawnSync(["git", "-C", dir, ...args])
			.stdout.toString()
			.trim();
	git("init", "-q", "-b", "main");
	git("add", ".");
	git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", name);
	return { dir, sha: git("rev-parse", "HEAD") };
}

/** Puts `portia` on PATH as a link to `into`'s entry point. */
function linkPortia(into: string) {
	const bin = mkdtempSync(join(tmpdir(), "eval-bin-"));
	symlinkSync(join(into, "src/cli/main.ts"), join(bin, "portia"));
	process.env.PATH = `${bin}:${saved.path}`;
}

it("records the portia on PATH and its own commit beside the recorded checkout", async () => {
	const recorded = checkout("recorded");
	const installed = checkout("installed");
	linkPortia(installed.dir);
	process.env.PORTIA_CHECKOUT = recorded.dir;
	const v = await portiaVersion();
	expect(v.sha).toBe(recorded.sha);
	expect(v.executable?.sha).toBe(installed.sha);
	expect(v.executable?.sha).not.toBe(v.sha);
	expect(v.executable?.dirty).toBe(false);
});

it("without PORTIA_CHECKOUT the recorded checkout is the executable's own, and a hot patch shows as dirty", async () => {
	const linked = checkout("linked");
	linkPortia(linked.dir);
	delete process.env.PORTIA_CHECKOUT;
	const clean = await portiaVersion();
	expect(clean.sha).toBe(linked.sha);
	expect(clean.executable?.sha).toBe(linked.sha);
	writeFileSync(join(linked.dir, "src/cli/main.ts"), "// patched\n");
	expect((await portiaVersion()).executable?.dirty).toBe(true);
});
