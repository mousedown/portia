import { existsSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { remindWithin } from "../../src/cli/commands/worker";
import { testProfile } from "../../src/core/config";
import { type ExecOpts, spawnExec, useSpawner } from "../../src/core/exec";
import { runPath } from "../../src/core/rundir";
import { appendRow, readRows } from "../../src/core/runlog";
import { REMINDERS } from "../../src/notify/park";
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
	WAVE1,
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

	it("gives a command at the deadline a second, and one long past it 1 ms", async () => {
		const at = timedCtx(timedProcs().procs);
		await probe(quietWorker(), { ...at.ctx, deadline: T0 });
		expect(at.git).toEqual([1_000, 1_000]);
		const past = timedCtx(timedProcs().procs);
		await probe(quietWorker(), { ...past.ctx, deadline: T0 - HOUR });
		expect(past.git).toEqual([1, 1]);
	});

	it("ends a run of commands cut short to fit a deadline within deadline + grace", async () => {
		// Every command hangs until its timeout, which moves the clock on by that much.
		let clock = T0;
		let commands = 0;
		const hang = (timeoutMs = Number.POSITIVE_INFINITY) => {
			commands++;
			clock += timeoutMs;
			return undefined;
		};
		const ctx = {
			exec: async (_cmd: string, _args: string[], opts?: ExecOpts) => {
				hang(opts?.timeoutMs);
				return { code: 124, stdout: "", stderr: "" };
			},
			stallMin: 30,
			probeTimeoutMs: 7_000,
			deadline: T0 + 2_000,
			now: () => clock,
			procs: {
				...timedProcs().procs,
				identity: (_pid: number, ms?: number) => hang(ms),
				cpu: (_pid: number, ms?: number) => hang(ms),
			},
		};
		const rec = quietWorker();
		const seen = await probe(rec, ctx);
		await collect(rec, ctx, seen);
		expect(commands).toBeGreaterThan(4);
		// Each command after the budget is spent still gets its 1 ms.
		expect(clock).toBeLessThanOrEqual(ctx.deadline + 1_000 + commands);
	});
});

describe("stopping a stalled worker", () => {
	const stall = { state: "stalled" as const, reason: "quiet" };
	const stops = async (identity: Procs["identity"]) => {
		const stopped: number[] = [];
		const { ctx } = timedCtx({
			...timedProcs().procs,
			identity,
			stop: (pid) => {
				stopped.push(pid);
			},
		});
		const done = await collect(quietWorker(), ctx, stall);
		expect(done?.outcome.ok).toBe(false);
		return stopped;
	};

	it("neither stops nor records a stalled, live pid whose identity cannot be read", async () => {
		const stopped: number[] = [];
		const { ctx } = timedCtx({
			...timedProcs().procs,
			identity: () => undefined,
			stop: (pid) => {
				stopped.push(pid);
			},
		});
		expect(await collect(quietWorker(), ctx, stall)).toBeUndefined();
		expect(stopped).toEqual([]);
	});

	it("records the stall of a pid that has exited", async () => {
		const { ctx } = timedCtx(timedProcs(false).procs);
		const done = await collect(quietWorker(), ctx, stall);
		expect(done?.outcome.ok).toBe(false);
	});

	it("leaves alone a pid whose identity does not match", async () => {
		expect(await stops(() => "Thu Jan 1 09:30:00 2026")).toEqual([]);
	});

	it("stops a pid whose identity matches, or where none can be read at all", async () => {
		expect(await stops(() => "Thu Jan 1 09:00:00 2026")).toEqual([4242]);
		expect(await stops(undefined)).toEqual([4242]);
	});
});

describe("collecting a finished result", () => {
	const finished = { state: "finished" as const };
	const withResult = (proc?: string) => {
		const rec = { ...quietWorker(), proc };
		writeFileSync(rec.result, "{}");
		return rec;
	};

	it("defers it while the process runs, and applies it once it is gone", async () => {
		let live = true;
		const { ctx } = timedCtx({
			...timedProcs().procs,
			alive: () => live,
			identity: () => undefined,
		});
		const rec = withResult("Thu Jan 1 09:00:00 2026");
		expect(await collect(rec, ctx, finished)).toBeUndefined();
		live = false;
		expect(await collect(rec, ctx, finished)).toBeDefined();
	});

	it("defers it for a live pid the record cannot identify", async () => {
		const { ctx } = timedCtx(timedProcs().procs);
		const rec = { ...withResult(), startedAt: new Date(T0).toISOString() };
		expect(await collect(rec, ctx, finished)).toBeUndefined();
	});

	it("applies it once stopping the worker has ended its process", async () => {
		let live = true;
		const { ctx } = timedCtx({
			...timedProcs().procs,
			alive: () => live,
			stop: () => {
				live = false;
			},
		});
		const rec = withResult("Thu Jan 1 09:00:00 2026");
		expect(await collect(rec, ctx, finished)).toBeDefined();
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

	/** A sibling parked an hour ago, so its reminder is due. */
	const parkSibling = () =>
		appendRow(runPath(PARENT), {
			at: new Date(Date.now() - HOUR).toISOString(),
			child: WAVE1[0],
			stage: "result",
			status: "parked",
			attempt: 1,
			data: { message: "Which way?" },
		});
	/** Runs `fn` with notifications on and `hang-notify` ending only when it is killed. */
	const withHangingNotify = async (
		fn: (signals: AbortSignal[]) => Promise<void>,
	) => {
		const signals: AbortSignal[] = [];
		const restore = useSpawner((cmd, args, opts) => {
			if (cmd !== "hang-notify") return spawnExec(cmd, args, opts);
			const signal = opts?.signal;
			if (signal) signals.push(signal);
			return new Promise((resolve) => {
				signal?.addEventListener("abort", () =>
					resolve({ code: 137, stdout: "", stderr: "" }),
				);
			});
		});
		const notify = process.env.PORTIA_NOTIFY;
		delete process.env.PORTIA_NOTIFY;
		try {
			await fn(signals);
		} finally {
			process.env.PORTIA_NOTIFY = notify;
			restore();
		}
	};

	it("sends and marks no reminder when too little of the wait is left", async () => {
		run = await fixtureRun({
			workers: { [SPINE]: { hang: "always" } },
			workerFields: "waitMin: 0.05",
			profile: 'notify: { onPark: "hang-notify", remindMin: 1 },',
		});
		await run.approvePlan();
		await run.start(SPINE);
		parkSibling();
		const portia = run.portia;
		await withHangingNotify(async (signals) => {
			const w = await within(
				portia("worker", "wait", SPINE, "--parent", PARENT, "--poll", "1"),
				30_000,
			);
			expect(w.settled).toBe(true);
			if (w.settled) expect(JSON.parse(w.value.out).status).toBe("stalled");
			expect(signals).toEqual([]);
			expect(existsSync(join(runPath(PARENT), REMINDERS))).toBe(false);
		});
	}, 180_000);

	it("kills a hanging reminder and returns only once it has ended", async () => {
		run = await fixtureRun({});
		await run.approvePlan();
		parkSibling();
		await withHangingNotify(async (signals) => {
			const r = await within(
				remindWithin(100, runPath(PARENT), PARENT, {
					onPark: "hang-notify",
					remindMin: 1,
				}),
				10_000,
			);
			expect(r.settled).toBe(true);
			expect(signals.map((s) => s.aborted)).toEqual([true]);
			// The lock is released, so no reminding is left running.
			expect(existsSync(join(runPath(PARENT), "notify.lock"))).toBe(false);
		});
	}, 180_000);

	it("returns a stall at a deadline reached during application, recording nothing", async () => {
		run = await fixtureRun({ workerFields: "waitMin: 0.2" });
		await run.approvePlan();
		await run.start(SPINE);
		const results = () =>
			readRows(runPath(PARENT)).rows.filter(
				(r) => r.child === SPINE && r.stage === "result",
			);
		const wait = () =>
			within(
				(run as Run).portia(
					"worker",
					"wait",
					SPINE,
					"--parent",
					PARENT,
					"--poll",
					"1",
				),
				60_000,
			);
		// The application's diff of the child's branch ends only when it is killed.
		const killed: boolean[] = [];
		const restore = useSpawner((cmd, args, opts) => {
			if (cmd !== "git" || args[0] !== "diff" || args[1] !== "--name-only")
				return spawnExec(cmd, args, opts);
			return new Promise((resolve) => {
				opts?.signal?.addEventListener("abort", () => {
					killed.push(true);
					resolve({ code: 137, stdout: "", stderr: "" });
				});
			});
		});
		try {
			const w = await wait();
			expect(w.settled).toBe(true);
			if (w.settled) expect(JSON.parse(w.value.out).status).toBe("stalled");
		} finally {
			restore();
		}
		expect(killed).toEqual([true]);
		expect(results()).toEqual([]);
		// The next wait applies it.
		const next = await wait();
		expect(next.settled).toBe(true);
		if (next.settled) expect(JSON.parse(next.value.out).status).toBe("done");
		expect(results()).toHaveLength(1);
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
