import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { testProfile } from "../../src/core/config";
import type { ExecOpts } from "../../src/core/exec";
import {
	collect,
	type Procs,
	probe,
	startWorker,
	type WorkerRecord,
} from "../../src/worker/detached";
import {
	fixtureRun,
	PARENT,
	type Run,
	SPINE,
	within,
} from "../acceptance/runs/support";

const T0 = Date.parse("2026-01-01T10:00:00Z");
const HOUR = 60 * 60_000;

/** A live process whose start reads as recorded, noting the timeout each `ps` was given. */
function timedProcs(live = true) {
	const identity: (number | undefined)[] = [];
	const cpu: (number | undefined)[] = [];
	const procs: Procs = {
		start: () => 4242,
		alive: () => live,
		stop: () => {},
		identity: (_pid, timeoutMs) => {
			identity.push(timeoutMs);
			return "Thu Jan 1 09:00:00 2026";
		},
		cpu: (_pid, timeoutMs) => {
			cpu.push(timeoutMs);
			return 0;
		},
	};
	return { procs, identity, cpu };
}

function quietWorker(): WorkerRecord {
	const root = mkdtempSync(join(tmpdir(), "portia-wait-"));
	const log = join(root, "worker.log");
	writeFileSync(log, "");
	const old = new Date(T0 - HOUR);
	utimesSync(log, old, old);
	return {
		child: "ACME-2",
		attempt: 1,
		pid: 4242,
		proc: "Thu Jan 1 09:00:00 2026",
		worktree: root,
		log,
		result: join(root, "result.json"),
		startedAt: old.toISOString(),
	};
}

function timedCtx(procs: Procs) {
	const git: (number | undefined)[] = [];
	return {
		git,
		ctx: {
			exec: async (_cmd: string, _args: string[], opts?: ExecOpts) => {
				git.push(opts?.timeoutMs);
				return { code: 1, stdout: "", stderr: "" };
			},
			stallMin: 30,
			probeTimeoutMs: 7_000,
			procs,
			now: () => T0,
		},
	};
}

describe("probe command timeouts", () => {
	it("gives the identity ps, the CPU ps and git the configured timeout", async () => {
		const p = timedProcs();
		const { ctx, git } = timedCtx(p.procs);
		await probe(quietWorker(), ctx);
		expect(p.identity).toEqual([7_000]);
		expect(p.cpu).toEqual([7_000]);
		expect(git).toEqual([7_000, 7_000]);
	});

	it("bounds the identity ps of a collect too", async () => {
		const p = timedProcs();
		const { ctx } = timedCtx(p.procs);
		await collect(quietWorker(), ctx, { state: "stalled", reason: "quiet" });
		expect(p.identity).toEqual([7_000]);
	});

	it("bounds the identity ps of a start by workers.probeTimeoutSec", () => {
		const p = timedProcs();
		startWorker(
			{
				dir: mkdtempSync(join(tmpdir(), "portia-wait-")),
				key: "ACME-2",
				attempt: 1,
				role: "child",
				model: "sonnet",
				worktree: "/wt/ACME-2",
				brief: "the brief",
				workers: { ...testProfile().workers, probeTimeoutSec: 7 },
				denyRules: [],
			},
			p.procs,
		);
		expect(p.identity).toEqual([7_000]);
	});

	it("cuts every command to what is left before a deadline, plus a second", async () => {
		const p = timedProcs();
		const { ctx, git } = timedCtx(p.procs);
		await probe(quietWorker(), { ...ctx, deadline: T0 + 2_000 });
		expect(p.identity).toEqual([3_000]);
		expect(p.cpu).toEqual([3_000]);
		expect(git).toEqual([3_000, 3_000]);
	});

	it("still gives a command a second once the deadline has passed", async () => {
		const p = timedProcs();
		const { ctx, git } = timedCtx(p.procs);
		await probe(quietWorker(), { ...ctx, deadline: T0 - HOUR });
		expect(git).toEqual([1_000, 1_000]);
	});
});

describe("worker wait deadline", () => {
	let run: Run | undefined;
	afterEach(async () => {
		await run?.done();
		run = undefined;
	});

	it("returns at its deadline even when --poll is longer", async () => {
		run = await fixtureRun({
			workers: { [SPINE]: { hang: "always" } },
			workerFields: "waitMin: 0.05",
		});
		await run.approvePlan();
		await run.start(SPINE);
		const w = await within(
			run.portia("worker", "wait", SPINE, "--parent", PARENT, "--poll", "600"),
			30_000,
		);
		expect(w.settled).toBe(true);
		if (w.settled) expect(JSON.parse(w.value.out).status).toBe("stalled");
	}, 180_000);

	it("ends drive instead of starting another wait", async () => {
		run = await fixtureRun({
			workers: { [SPINE]: { hang: "always" } },
			workerFields: "waitMin: 0.05",
		});
		await run.approvePlan();
		const d = await within(run.drive(), 60_000);
		expect(d.settled).toBe(true);
		if (!d.settled) return;
		expect(d.value.result?.stop).toMatchObject({
			kind: "failed",
			child: SPINE,
			step: "worker-wait",
			reason: expect.stringContaining('"status":"stalled"'),
		});
		expect(
			d.value.result?.steps.filter((s) => s.step === "worker-wait"),
		).toEqual([]);
	}, 180_000);
});
