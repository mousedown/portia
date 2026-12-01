import { afterEach, expect, it } from "vitest";
import {
	fixtureRun,
	PARENT,
	type Run,
	SPINE,
	waitFor,
	within,
	workerRecord,
} from "./support";

let run: Run | undefined;
afterEach(async () => {
	await run?.done();
	run = undefined;
});

const wait = (r: Run) =>
	r.portia("worker", "wait", SPINE, "--parent", PARENT, "--poll", "1");

it("L5: Given a child dispatched again during a worker wait, Then the old wait returns and the new attempt is the one waited on", async () => {
	// Attempt 1's worker never finishes; attempt 2's does its work.
	run = await fixtureRun({ workers: { [SPINE]: { hang: "first" } } });
	await run.approvePlan();
	expect(await run.start(SPINE)).toBe(1);

	const old = wait(run);
	await new Promise((r) => setTimeout(r, 2_000));
	// The child is dispatched again while the first wait still runs.
	const again = await run.portia("dispatch", SPINE, "--parent", PARENT);
	expect(again.code, again.err).toBe(0);
	expect(JSON.parse(again.out)).toMatchObject({ attempt: 2 });

	const returned = await within(old, 15_000);
	expect(returned.settled, "the old wait returned").toBe(true);
	// It returned without recording a result for the superseded attempt.
	expect(
		run.rows().filter((r) => r.child === SPINE && r.stage === "result"),
	).toEqual([]);

	const started = await run.portia(
		"worker",
		"start",
		SPINE,
		"--parent",
		PARENT,
	);
	expect(started.code, started.err).toBe(0);
	await waitFor(() => workerRecord(SPINE).attempt === 2, 10_000, "attempt 2");
	const next = await within(wait(run), 60_000);
	expect(next.settled, "the new wait returned").toBe(true);
	if (!next.settled) return;
	expect(JSON.parse(next.value.out)).toMatchObject({ status: "done" });
	expect(
		run
			.rows()
			.filter((r) => r.child === SPINE && r.stage === "result")
			.map((r) => ({ attempt: r.attempt, status: r.status })),
	).toEqual([{ attempt: 2, status: "done" }]);
}, 180_000);
