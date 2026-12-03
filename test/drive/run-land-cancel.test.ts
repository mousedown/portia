import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { testProfile } from "../../src/core/config";
import type { GateReport } from "../../src/gate/run";
import { initIntegration, land } from "../../src/land/integration-and-land";
import { hybridExec, sandbox } from "../helpers/git-sandbox";
import { child, parent, spine } from "../helpers/plan";
import { FakeTracker } from "../support/fake-tracker";

const plan = parent([spine(), child("ACME-2", { summary: "Set-up rules" })]);
const pass = async (): Promise<GateReport> => ({
	kind: "exit",
	ok: true,
	steps: [],
});

async function setup(
	gate: () => Promise<GateReport>,
	onExec: (cmd: string, args: string[]) => void = () => {},
) {
	const s = await sandbox();
	const dir = mkdtempSync(join(s.root, "run-"));
	const profile = {
		...testProfile(),
		repo: "acme-web",
		worktreesDir: join(s.root, "wt"),
	};
	const { exec: inner, ghCalls } = hybridExec((args) => {
		if (args[1] === "list") return { stdout: "[]" };
		if (args[1] === "create")
			return { stdout: "https://github.com/o/r/pull/42\n" };
		if (args[1] === "checks")
			return { stdout: JSON.stringify([{ name: "unit", bucket: "pass" }]) };
		return {};
	});
	const exec: typeof inner = (cmd, args, opts) => {
		onExec(cmd, args);
		return inner(cmd, args, opts);
	};
	const tracker = new FakeTracker().add({
		key: "ACME-2",
		summary: "Set-up rules",
		description: "",
		blockedBy: [],
	});
	const ctx = {
		exec,
		profile,
		repoRoot: s.repo,
		dir,
		plan,
		tracker,
		gate,
		lockOpts: { timeoutMs: 50, pollMs: 10 },
		checksPollMs: 5,
		checksWaitMs: 100,
	};
	await initIntegration(ctx);
	const wt = join(profile.worktreesDir, profile.repo, "ACME-2");
	await s.g(
		s.repo,
		"worktree",
		"add",
		"-B",
		"portia/ACME-2",
		wt,
		"origin/portia/ACME-0",
	);
	writeFileSync(
		join(dir, "env-ACME-2.json"),
		JSON.stringify({
			worktree: wt,
			branch: "portia/ACME-2",
			db: "d",
			port: 1,
			envFile: "/x",
		}),
	);
	return { ctx, ghCalls };
}

it("a land cancelled during its gate is an infra cancellation, not a gate failure", async () => {
	const ac = new AbortController();
	const s = await setup(async () => {
		ac.abort();
		return {
			kind: "exit",
			ok: false,
			steps: [{ name: "unit", ok: false, tail: "killed" }],
		} as unknown as GateReport;
	});
	const out = await land("ACME-2", s.ctx, ac.signal);
	expect(out).toMatchObject({ status: "failed", infra: true });
	expect(JSON.stringify(out)).toContain("cancelled");
	expect(JSON.stringify(out)).not.toContain("exit gate failed");
	expect(s.ghCalls.some((a) => a[1] === "merge")).toBe(false);
});

it("a land cancelled while its gate throws is infra, not a rethrow", async () => {
	const ac = new AbortController();
	const s = await setup(async () => {
		ac.abort();
		throw new Error("killed");
	});
	expect(await land("ACME-2", s.ctx, ac.signal)).toMatchObject({
		status: "failed",
		infra: true,
	});
});

it("an abort between the pin check and the merge does not merge", async () => {
	const ac = new AbortController();
	let pinning = false;
	const s = await setup(pass, (cmd, args) => {
		// The pin check's first call; the gate and CI wait are over by then.
		if (cmd === "git" && args[0] === "ls-remote" && !pinning) {
			pinning = true;
			ac.abort();
		}
	});
	const out = await land("ACME-2", s.ctx, ac.signal);
	expect(pinning).toBe(true);
	expect(out).toMatchObject({ status: "failed", infra: true });
	expect(s.ghCalls.some((a) => a[1] === "merge")).toBe(false);
});
