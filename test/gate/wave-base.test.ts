import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { testProfile } from "../../src/core/config";
import { appendRow, readRows } from "../../src/core/runlog";
import { runWaveGate } from "../../src/gate/wave";
import { fakeExec } from "../helpers/fake-exec";
import { child, parent, spine } from "../helpers/plan";

const plan = parent([spine(), child("ACME-2", { wave: 1 })]);
const profile = {
	...testProfile(),
	gates: {
		task: [],
		exit: [],
		epic: [
			{ name: "unit", cmd: "bun test", heavy: true, cwd: "root" as const },
		],
	},
	waveGate: { steps: ["unit"] },
};

/** `merge` is what `git merge origin/main` does: "clean" moves the tip, "conflict" fails. */
function setup(merge: "clean" | "up-to-date" | "conflict") {
	const dir = join(mkdtempSync(join(tmpdir(), "portia-wave-base-")), "run");
	mkdirSync(dir);
	appendRow(dir, {
		child: "ACME-1",
		attempt: 1,
		stage: "landed",
		status: "landed",
	});
	// The integration branch on origin, and the worktree's HEAD.
	let origin = "aaa111";
	let tip = origin;
	const f = fakeExec((c) => {
		if (c.cmd !== "git") return undefined;
		if (c.args[0] === "rev-parse") return { stdout: `${tip}\n` };
		if (c.args[0] === "reset") tip = origin;
		if (c.args[0] === "merge" && c.args[1] === "--no-edit") {
			if (merge === "conflict") return { code: 1, stderr: "CONFLICT" };
			if (merge === "clean") tip = "bbb222";
		}
		if (c.args[0] === "diff" && c.args.includes("--diff-filter=U"))
			return { stdout: "src/a.ts\n" };
		if (c.args[0] === "push") origin = tip;
		return undefined;
	});
	const integration = mkdtempSync(join(tmpdir(), "portia-int-"));
	mkdirSync(join(integration, profile.packageDir), { recursive: true });
	const ctx = {
		exec: f.exec,
		profile,
		dir,
		plan,
		integration,
		repoRoot: mkdtempSync(join(tmpdir(), "portia-main-")),
	};
	return { ...f, dir, ctx };
}

it("brings the integration branch up to main and pushes it before the steps run", async () => {
	const s = setup("clean");
	const r = await runWaveGate(s.ctx, 0);
	expect(r.ok).toBe(true);
	const lines = s.calls.map(s.line);
	const merged = lines.indexOf("git merge --no-edit origin/main");
	const pushed = lines.indexOf("git push origin HEAD:portia/ACME-0");
	const ran = lines.indexOf("sh -c bun test");
	expect(merged).toBeGreaterThan(-1);
	expect(pushed).toBeGreaterThan(merged);
	expect(ran).toBeGreaterThan(pushed);
	expect(r.tip).toBe("bbb222");
});

it("does not push when main has not moved", async () => {
	const s = setup("up-to-date");
	expect((await runWaveGate(s.ctx, 0)).ok).toBe(true);
	expect(s.calls.map(s.line).some((l) => l.startsWith("git push"))).toBe(false);
});

it("a conflict with main fails the wave gate at its base step, and nothing else runs", async () => {
	const s = setup("conflict");
	const r = await runWaveGate(s.ctx, 0);
	expect(r.ok).toBe(false);
	expect(r.steps).toEqual([
		{
			name: "base",
			ok: false,
			tail: expect.stringContaining(
				"main conflicts with portia/ACME-0 in src/a.ts",
			),
		},
	]);
	const lines = s.calls.map(s.line);
	expect(lines).toContain("git merge --abort");
	expect(lines.some((l) => l.startsWith("sh "))).toBe(false);
	expect(lines.some((l) => l.startsWith("git push"))).toBe(false);
	expect(readRows(s.dir).rows.at(-1)).toMatchObject({
		stage: "wave-gate",
		status: "fail",
		data: { wave: 0, steps: [{ name: "base", ok: false }] },
	});
});
