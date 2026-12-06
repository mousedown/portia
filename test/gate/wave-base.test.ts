import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { testProfile } from "../../src/core/config";
import { appendRow, readRows } from "../../src/core/runlog";
import { withLock } from "../../src/gate/lock";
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

/**
 * `merge` is what `git merge origin/main` does: "clean" moves the tip, "conflict" fails with
 * unmerged files, "error" fails with none.
 */
function setup(
	merge: "clean" | "up-to-date" | "conflict" | "error",
	/** A land that pushes this tip once the base update has pushed its own. */
	landAfterBase?: string,
) {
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
		if (c.args[0] === "reset") {
			const to = c.args[2] ?? "";
			tip = to.startsWith("origin/") ? origin : to;
		}
		if (c.args[0] === "merge" && c.args[1] === "--no-edit") {
			if (merge === "conflict") return { code: 1, stderr: "CONFLICT" };
			if (merge === "error")
				return {
					code: 128,
					stderr: "merge: origin/main - not something we can merge",
				};
			if (merge === "clean") tip = "bbb222";
		}
		if (c.args[0] === "diff" && c.args.includes("--diff-filter=U"))
			return { stdout: merge === "conflict" ? "src/a.ts\n" : "" };
		if (c.args[0] === "push") origin = landAfterBase ?? tip;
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

it("gates exactly the tip the base update pushed, even when a land pushes in between", async () => {
	const s = setup("clean", "ccc333");
	const r = await runWaveGate(s.ctx, 0);
	expect(r.ok).toBe(true);
	expect(r.tip).toBe("bbb222");
	const lines = s.calls.map(s.line);
	const reset = lines.lastIndexOf("git reset --hard bbb222");
	expect(reset).toBeGreaterThan(
		lines.indexOf("git push origin HEAD:portia/ACME-0"),
	);
	expect(lines.indexOf("sh -c bun test")).toBeGreaterThan(reset);
	expect(readRows(s.dir).rows.at(-1)).toMatchObject({
		stage: "wave-gate",
		status: "pass",
		data: { wave: 0, tip: "bbb222" },
	});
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

it("a merge that fails without a conflict throws git's error rather than reporting a conflict", async () => {
	const s = setup("error");
	await expect(runWaveGate(s.ctx, 0)).rejects.toThrow(
		"not something we can merge",
	);
	const lines = s.calls.map(s.line);
	expect(lines.some((l) => l.startsWith("sh "))).toBe(false);
	expect(readRows(s.dir).rows.some((r) => r.stage === "wave-gate")).toBe(false);
});

it("does not touch the integration worktree while a gate holds the heavy lock", async () => {
	const s = setup("clean");
	let release = () => {};
	const gate = new Promise<void>((r) => {
		release = r;
	});
	let started = () => {};
	const holding = new Promise<void>((r) => {
		started = r;
	});
	const other = withLock(s.dir, async () => {
		started();
		await gate;
	});
	await holding;
	const wave = runWaveGate(s.ctx, 0);
	await new Promise((r) => setTimeout(r, 600));
	expect(s.calls.map(s.line).some((l) => l.startsWith("git "))).toBe(false);
	release();
	await other;
	expect((await wave).ok).toBe(true);
	expect(s.calls.map(s.line)).toContain("git merge --no-edit origin/main");
});
