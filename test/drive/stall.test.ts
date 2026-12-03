import { spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { markLimited } from "../../src/core/accounts";
import { ProfileSchema } from "../../src/core/config";
import { readRows } from "../../src/core/runlog";
import type { RunRow } from "../../src/core/types";
import {
	currentStall,
	diagnoseStall,
	isStallRow,
	recordStall,
	STALL_STAGE,
	type StallRun,
	stallText,
} from "../../src/drive/stall";
import { phrase } from "../../src/view/model/phrase";
import acme from "../fixtures/profile";
import { child, parent, spine } from "../helpers/plan";

const S = "ACME-1";
const plan = parent([spine(), child("ACME-2"), child("ACME-3")]);
const T0 = Date.UTC(2026, 0, 1);
const MIN = 60_000;
const at = (ms: number) => new Date(ms).toISOString();
const row = (
	key: string,
	o: Partial<RunRow> & Pick<RunRow, "stage">,
	ms = T0,
): RunRow => ({ at: at(ms), child: key, attempt: 1, ...o });
const approved = row(plan.key, { stage: "approval", status: "approved" });

const profileOf = (o: Record<string, unknown> = {}, base: object = acme) =>
	ProfileSchema.parse({
		...base,
		workers: { mode: "detached" },
		stall: { afterMinutes: 30 },
		...o,
	});

let dir: string;
let home: string;
let savedHome: string | undefined;
const kids: number[] = [];
beforeEach(() => {
	const root = mkdtempSync(join(tmpdir(), "portia-stall-"));
	dir = join(root, "runs", plan.key);
	home = join(root, "home");
	spawnSync("mkdir", ["-p", dir, home]);
	savedHome = process.env.PORTIA_HOME;
	process.env.PORTIA_HOME = home;
});
afterEach(() => {
	for (const pid of kids.splice(0))
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	if (savedHome === undefined) delete process.env.PORTIA_HOME;
	else process.env.PORTIA_HOME = savedHome;
	rmSync(join(dir, "../.."), { recursive: true, force: true });
});

const run = (rows: RunRow[], o: Partial<StallRun> = {}): StallRun => ({
	plan,
	rows,
	dir,
	profile: profileOf(),
	...o,
});
const deadPid = () =>
	Number(spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout);
const lock = (name: string, pid: number) => {
	const path = join(dir, name);
	writeFileSync(path, JSON.stringify({ pid }));
	return path;
};

describe("diagnoseStall", () => {
	it("is null while the run has moved within stall.afterMinutes", () => {
		expect(diagnoseStall(run([approved]), T0 + 29 * MIN)).toBeNull();
	});

	it("is null before anything has moved, and when no child is ready", () => {
		expect(diagnoseStall(run([]), T0 + 60 * MIN)).toBeNull();
		const spineRunning = [approved, row(S, { stage: "dispatched" })];
		expect(diagnoseStall(run(spineRunning), T0 + 60 * MIN)).toBeNull();
	});

	it("names the top ready child, quiet past stall.afterMinutes, with no hold found", () => {
		expect(diagnoseStall(run([approved]), T0 + 30 * MIN)).toEqual({
			child: S,
			since: at(T0),
			holds: [],
			released: [],
		});
	});

	it("names a lock whose holder is gone as a soft hold, with its holder and since when", () => {
		const pid = deadPid();
		const path = lock("dispatch.lock", pid);
		const s = diagnoseStall(run([approved]), T0 + 31 * MIN);
		expect(s?.holds).toEqual([
			expect.objectContaining({
				kind: "lock",
				soft: true,
				detail: path,
				holder: String(pid),
			}),
		]);
		expect(s?.holds[0]?.since).toBeDefined();
	});

	it("names a lock a live process has held since before the run moved as a hard hold", () => {
		const p = spawn("sleep", ["30"], { stdio: "ignore" });
		kids.push(Number(p.pid));
		const path = lock("land.lock", Number(p.pid));
		const old = new Date(T0 - MIN);
		utimesSync(path, old, old);
		lock("heavy.lock", Number(p.pid));
		const s = diagnoseStall(run([approved]), T0 + 31 * MIN);
		// The heavy lock was taken after the run last moved: it is work, not a hold.
		expect(s?.holds).toEqual([
			expect.objectContaining({
				kind: "lock",
				soft: false,
				detail: path,
				holder: String(p.pid),
			}),
		]);
	});

	it("names an account at its usage limit as a hard hold on a dispatchable child", () => {
		markLimited("default", Date.now() + 60 * MIN, "usage limit reached", {
			home,
		});
		const s = diagnoseStall(run([approved]), T0 + 31 * MIN);
		expect(s?.holds).toEqual([
			expect.objectContaining({
				kind: "usage-limit",
				soft: false,
				rule: "workers.accounts",
			}),
		]);
	});

	it("names a failed wave gate as a hard hold on a child waiting only on it", () => {
		const { waveGate: _, ...rest } = acme;
		const gated = profileOf({}, rest);
		const rows = [
			approved,
			row(S, { stage: "landed", status: "landed" }),
			row(plan.key, {
				stage: "wave-gate",
				status: "fail",
				data: { wave: 0 },
			}),
		];
		const s = diagnoseStall(run(rows, { profile: gated }), T0 + 31 * MIN);
		expect(s?.child).toBe("ACME-2");
		expect(s?.holds).toEqual([
			expect.objectContaining({ kind: "gate", soft: false, rule: "waveGate" }),
		]);
	});

	it("names a job busy past stall.jobMinutes, even while the run is otherwise moving", () => {
		const rows = [approved, row(S, { stage: "result", status: "done" })];
		const s = diagnoseStall(
			run(rows, { busy: [{ child: S, kind: "land", since: T0 }] }),
			T0 + 61 * MIN,
		);
		expect(s?.child).toBe(S);
		expect(s?.holds).toEqual([
			expect.objectContaining({
				kind: "job",
				soft: false,
				rule: "stall.jobMinutes",
				holder: S,
			}),
		]);
	});

	it("does not count a child waiting for a slot that live workers hold", () => {
		const rows = [
			approved,
			row(S, { stage: "landed", status: "landed" }),
			row("ACME-2", { stage: "dispatched" }),
		];
		const full = profileOf({ waveCap: 1 });
		expect(diagnoseStall(run(rows, { profile: full }), T0 + 60 * MIN)).toBe(
			null,
		);
	});
});

describe("recordStall", () => {
	it("releases a stale lock once, records one row, and records again only after the run moves", () => {
		const path = lock("dispatch.lock", deadPid());
		const first = recordStall(run([approved]), T0 + 31 * MIN);
		expect(first?.released.map((h) => h.kind)).toEqual(["lock"]);
		expect(existsSync(path)).toBe(false);
		const rows = readRows(dir).rows;
		expect(rows.filter(isStallRow)).toEqual([
			expect.objectContaining({
				child: plan.key,
				status: "released",
				data: expect.objectContaining({ child: S }),
			}),
		]);
		const logged = [approved, ...rows];
		expect(currentStall(logged)?.child).toBe(S);
		expect(recordStall(run(logged), T0 + 40 * MIN)).toBeUndefined();

		const moved = [...logged, row(S, { stage: "dispatched" }, T0 + 41 * MIN)];
		expect(currentStall(moved)).toBeUndefined();
	});

	it("releases nothing for a hard hold", () => {
		markLimited("default", Date.now() + 60 * MIN, "usage limit reached", {
			home,
		});
		const s = recordStall(run([approved]), T0 + 31 * MIN);
		expect(s?.released).toEqual([]);
		expect(readRows(dir).rows.filter(isStallRow)[0]?.status).toBe("held");
	});
});

describe("stallText", () => {
	it("names the child, since when, each hold with its rule, and what was released", () => {
		const hold = {
			kind: "lock" as const,
			soft: true,
			rule: "a lock whose holder is gone is stale",
			detail: "/r/dispatch.lock",
			holder: "42",
		};
		expect(
			stallText({ child: S, since: at(T0), holds: [hold], released: [hold] }),
		).toBe(
			`${S} stalled since ${at(T0)}: /r/dispatch.lock (held by 42) [a lock whose holder is gone is stale], released`,
		);
		expect(
			stallText({ child: S, since: at(T0), holds: [], released: [] }),
		).toBe(`${S} stalled since ${at(T0)}: no hold found`);
	});
});

describe("the view's stall line", () => {
	it("names the child and each hold, marking those released", () => {
		const hold = {
			kind: "lock" as const,
			soft: true,
			rule: "a lock whose holder is gone is stale",
			detail: "/r/dispatch.lock",
			holder: "42",
		};
		const limit = {
			kind: "usage-limit" as const,
			soft: false,
			rule: "workers.accounts",
			detail: "every account is at its usage limit",
		};
		const p = phrase(
			row(plan.key, {
				stage: STALL_STAGE,
				status: "released",
				data: {
					child: S,
					since: at(T0),
					holds: [hold, limit],
					released: [hold],
				},
			}),
		);
		expect(p).toMatchObject({ label: `${S} stalled`, role: "parked" });
		expect(p.detail).toBe(
			"lock /r/dispatch.lock held by 42 (released) · usage-limit every account is at its usage limit",
		);
	});
});
