import { afterEach, expect, it } from "vitest";
import { fixtureRun, type Run, toWave1, WAVE1, within } from "./support";

const [STUCK, DONE] = WAVE1;
const LONG = 300_000;

let run: Run | undefined;
afterEach(async () => {
	await run?.done();
	run = undefined;
});

it(
	"L1: Given one worker wait job that never settles and another child done, Then drive lands the done child within a minute and reports the stuck job by name",
	async () => {
		// The stuck child's worker never finishes; a job busy for a minute is past the profile's limit.
		run = await fixtureRun({
			workers: { [STUCK]: { hang: "always" } },
			profile: "stall: { jobMinutes: 1 },",
		});
		await toWave1(run);

		const d = await within(run.drive(), 200_000);
		expect(d.settled, "drive returned rather than sitting idle").toBe(true);
		if (!d.settled) return;

		const rows = run.rows();
		const result = rows.find(
			(r) => r.child === DONE && r.stage === "result" && r.status === "done",
		);
		const landed = rows.find((r) => r.child === DONE && r.stage === "landed");
		expect(landed, `${DONE} landed`).toBeDefined();
		expect(
			Date.parse(String(landed?.at)) - Date.parse(String(result?.at)),
		).toBeLessThan(60_000);

		// Drive stopped on the stuck job, naming it, rather than waiting on it for good.
		const stop = d.value.result?.stop;
		expect(stop?.kind).not.toBe("epic-ready");
		expect(JSON.stringify(stop)).toContain(STUCK);
		expect(JSON.stringify(stop)).toMatch(/wait/);
		expect(rows.some((r) => r.child === STUCK && r.stage === "landed")).toBe(
			false,
		);
	},
	LONG,
);
