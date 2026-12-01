import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { accountStatus, markLimited } from "../../../src/core/accounts";
import { runPath } from "../../../src/core/rundir";
import { deadPid, fixtureRun, type Run, SPINE, stallRows } from "./support";

let run: Run | undefined;
afterEach(async () => {
	await run?.done();
	run = undefined;
});

/** Long enough that the plan's sign-off, the run's last move, is past `stall.afterMinutes`. */
const quiet = () => new Promise((r) => setTimeout(r, 1_500));

it("S1: Given a ready child held by a stale lock from a dead process, Then drive records one stall naming the lock and its holder, releases it once, and the child dispatches", async () => {
	run = await fixtureRun({ profile: "stall: { afterMinutes: 0.01 }," });
	await run.approvePlan();
	// The dispatch lock, left behind by a process that has since died.
	const holder = deadPid();
	const lock = join(runPath("GH-1"), "dispatch.lock");
	writeFileSync(
		lock,
		JSON.stringify({
			pid: holder,
			proc: "Thu Jan  1 00:00:00 2026",
			nonce: "left",
		}),
	);
	await quiet();

	const d = await run.drive();
	expect(d.result?.stop.kind, d.err).toBe("spec-signoff");

	const stalls = stallRows(run.rows());
	expect(stalls).toHaveLength(1);
	const stall = stalls[0]?.data as {
		child?: string;
		holds?: { kind: string; soft: boolean; detail: string; holder?: string }[];
		released?: { kind: string }[];
	};
	expect(stall.child).toBe(SPINE);
	const held = stall.holds?.find((h) => h.kind === "lock");
	expect(held).toMatchObject({ soft: true, holder: String(holder) });
	expect(held?.detail).toContain("dispatch.lock");
	expect(stall.released?.map((h) => h.kind)).toEqual(["lock"]);
	// Released, so the spine dispatched once and the stale lock is gone.
	expect(run.count(SPINE, "dispatched")).toBe(1);
	expect(existsSync(lock)).toBe(false);
}, 180_000);

it("S1: Given a ready child held only by a usage limit, Then drive records the stall and releases nothing", async () => {
	run = await fixtureRun({ profile: "stall: { afterMinutes: 0.01 }," });
	await run.approvePlan();
	const home = String(process.env.PORTIA_HOME);
	const until = Date.now() + 60 * 60_000;
	markLimited("default", until, "usage limit reached", { home });
	await quiet();

	await run.drive();

	const stalls = stallRows(run.rows());
	expect(stalls).toHaveLength(1);
	const stall = stalls[0]?.data as {
		child?: string;
		holds?: { kind: string; soft: boolean }[];
		released?: unknown[];
	};
	expect(stall.child).toBe(SPINE);
	expect(stall.holds).toEqual([
		expect.objectContaining({ kind: "usage-limit", soft: false }),
	]);
	expect(stall.released).toEqual([]);
	// The hard hold stands: still limited, and nothing dispatched.
	expect(
		accountStatus([{ name: "default" }], { home })[0]?.limitedUntil,
	).toBeDefined();
	expect(run.count(SPINE, "dispatched")).toBe(0);

	// A second drive while the run has not moved reports nothing new.
	await run.drive();
	expect(stallRows(run.rows())).toHaveLength(1);
}, 180_000);
