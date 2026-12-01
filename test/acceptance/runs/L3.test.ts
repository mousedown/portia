import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { must, realExec, spawnExec } from "../../../src/core/exec";
import { probe, type WorkerRecord } from "../../../src/worker/detached";
import { kill, liveProcess } from "./support";

const pids: number[] = [];
afterEach(() => {
	for (const p of pids.splice(0)) kill(p);
});

const HOUR = 60 * 60_000;

it("L3: Given a worker that has exited and whose pid is reused by a busy process, Then the probe reports it finished or stalled, never alive", async () => {
	const root = mkdtempSync(join(tmpdir(), "portia-l3-"));
	const worktree = join(root, "wt");
	await must(spawnExec, "git", ["init", "-q", worktree], { cwd: root });
	// The worker wrote its log an hour ago and exited. Its first `ps` failed, so its record
	// holds no process identity, and its pid now names a process busy on something else.
	const log = join(root, "worker.log");
	writeFileSync(log, '{"type":"system"}\n');
	const old = new Date(Date.now() - HOUR);
	utimesSync(log, old, old);
	const busy = liveProcess("sh", ["-c", "while :; do :; done"]);
	pids.push(busy);
	const rec: WorkerRecord = {
		child: "ACME-2",
		attempt: 1,
		pid: busy,
		worktree,
		log,
		result: join(root, "result.json"),
		startedAt: old.toISOString(),
	};
	// Probed as worker wait does, each probe a CPU sample interval after the last, so the
	// busy process's CPU is read as work.
	const start = Date.now();
	const states: string[] = [];
	for (let i = 0; i < 3; i++) {
		const at = start + i * 11_000;
		states.push(
			(await probe(rec, { exec: realExec, stallMin: 20, now: () => at })).state,
		);
		await new Promise((r) => setTimeout(r, 1_500));
	}
	expect(states).not.toContain("alive");
	for (const s of states) expect(["finished", "stalled"]).toContain(s);
}, 30_000);
