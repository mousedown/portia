import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { must, realExec, spawnExec } from "../../../src/core/exec";
import { probe, type WorkerRecord } from "../../../src/worker/detached";
import {
	fixtureRun,
	kill,
	liveProcess,
	PARENT,
	type Run,
	SPINE,
	startOf,
	within,
} from "./support";

let run: Run | undefined;
const pids: number[] = [];
// Each file lists, per fsmonitor call, the git that called it and the monitor's `sleep`.
const pidFiles: string[] = [];
afterEach(async () => {
	// The git goes first, so it does not call the monitor again once its `sleep` is gone.
	for (const f of pidFiles.splice(0))
		if (existsSync(f))
			for (const n of readFileSync(f, "utf8").split(/\s+/))
				if (Number(n) > 0) pids.push(Number(n));
	for (const p of pids.splice(0)) kill(p);
	await run?.done();
	run = undefined;
});

const HOUR = 60 * 60_000;

it("L2: Given a probe git status that never returns, Then it is killed within its timeout and the wait goes on", async () => {
	const root = mkdtempSync(join(tmpdir(), "portia-l2-"));
	const worktree = join(root, "wt");
	const git = (...args: string[]) =>
		must(spawnExec, "git", args, { cwd: worktree });
	await must(spawnExec, "git", ["init", "-q", worktree], { cwd: root });
	await git("config", "user.email", "l2@example.com");
	await git("config", "user.name", "L2");
	writeFileSync(join(worktree, "a.txt"), "a\n");
	await git("add", "-A");
	// The last commit is an hour old, so it is no sign of recent progress.
	const anHourAgo = new Date(Date.now() - HOUR).toISOString();
	await must(spawnExec, "git", ["commit", "-q", "-m", "a"], {
		cwd: worktree,
		env: {
			...(process.env as Record<string, string>),
			GIT_AUTHOR_DATE: anHourAgo,
			GIT_COMMITTER_DATE: anHourAgo,
		},
	});
	// A filesystem monitor that never answers: every `git status` here waits on it for good.
	const monitor = join(root, "monitor.sh");
	const monitorPids = join(root, "monitor.pids");
	pidFiles.push(monitorPids);
	writeFileSync(
		monitor,
		`#!/bin/sh\necho $PPID $$ >> '${monitorPids}'\nexec sleep 3600\n`,
	);
	chmodSync(monitor, 0o755);
	await git("config", "core.fsmonitor", monitor);
	writeFileSync(join(worktree, "b.txt"), "b\n");

	// A live, idle worker that last showed progress an hour ago, so the probe looks at its worktree.
	const pid = liveProcess("sleep", ["3600"]);
	pids.push(pid);
	const log = join(root, "worker.log");
	writeFileSync(log, "");
	const old = new Date(Date.now() - HOUR);
	utimesSync(log, old, old);
	const rec: WorkerRecord = {
		child: "ACME-2",
		attempt: 1,
		pid,
		proc: startOf(pid),
		worktree,
		log,
		result: join(root, "result.json"),
		startedAt: old.toISOString(),
	};
	// Each probe command may take two seconds before it is killed. `probeTimeoutMs` is the
	// probe's timeout per command, which drive takes from the profile's `workers.probeTimeoutSec`.
	const ctx = { exec: realExec, stallMin: 30, probeTimeoutMs: 2_000 };

	const started = Date.now();
	const seen = await within(probe(rec, ctx), 15_000);
	expect(seen.settled, "the probe returned").toBe(true);
	expect(Date.now() - started).toBeLessThan(15_000);
	// The killed command showed no progress, so an hour's quiet is a stall.
	if (seen.settled) expect(seen.value.state).toBe("stalled");
}, 30_000);

it("L2: Given a worker wait past its deadline, Then it returns a stall", async () => {
	// The spine's worker never finishes, and a wait may last three seconds in all.
	run = await fixtureRun({
		workers: { [SPINE]: { hang: "always" } },
		workerFields: "waitMin: 0.05",
	});
	await run.approvePlan();
	await run.start(SPINE);

	const started = Date.now();
	const w = await within(
		run.portia("worker", "wait", SPINE, "--parent", PARENT, "--poll", "1"),
		30_000,
	);
	expect(w.settled, "the wait returned at its deadline").toBe(true);
	if (!w.settled) return;
	expect(Date.now() - started).toBeLessThan(30_000);
	const out = JSON.parse(w.value.out) as { status?: string; reason?: string };
	expect(out.status).toBe("stalled");
	expect(out.reason).toMatch(/deadline|waitMin/);
}, 180_000);
