import { afterEach, expect, it } from "vitest";
import { spawnExec } from "../../../src/core/exec";
import { fixtureRun, PARENT, type Run, toWave1 } from "./support";

const LONG = 300_000;

let run: Run | undefined;
afterEach(async () => {
	await run?.done();
	run = undefined;
});

const waveGates = (r: Run) => r.rows().filter((x) => x.stage === "wave-gate");

it(
	"S3: Given a profile with no waveGate, Then the epic gate's steps run after each wave but the last, on the integration tip brought up to the base",
	async () => {
		run = await fixtureRun();
		await toWave1(run);
		// main moves after the integration branch was made, as another PR merging there does.
		const base = await run.pushMain(
			{ "NOTES.md": "Merged to main meanwhile.\n" },
			"docs: a change on main",
		);

		const d = await run.drive();
		expect(d.result?.stop.kind, d.err).toBe("epic-ready");

		// One wave gate, after wave 0, running every gates.epic step; none after the last wave.
		const gates = waveGates(run);
		expect(gates).toHaveLength(1);
		expect(gates[0]).toMatchObject({
			child: PARENT,
			status: "pass",
			data: {
				wave: 0,
				steps: [
					{ name: "test", ok: true },
					{ name: "acceptance", ok: true },
				],
			},
		});
		// It ran on a tip that holds main's change.
		const tip = String(gates[0]?.data?.tip);
		const ancestor = await spawnExec(
			"git",
			["merge-base", "--is-ancestor", base, tip],
			{ cwd: run.origin },
		);
		expect(ancestor.code, `${base} is in the gated tip ${tip}`).toBe(0);
	},
	LONG,
);

it(
	"S3: Given a wave whose change conflicts with the base, Then it fails at its wave gate, not at the epic gate",
	async () => {
		run = await fixtureRun();
		await toWave1(run);
		// main gets its own src/spine.ts, which the spine's change also adds.
		await run.pushMain(
			{ "src/spine.ts": 'export const spine = (): string => "main";\n' },
			"feat: a spine of main's own",
		);

		const d = await run.drive();
		expect(d.result?.stop, d.err).toMatchObject({
			kind: "failed",
			step: "wave-gate",
			child: PARENT,
		});
		if (d.result?.stop.kind !== "failed") return;
		expect(d.result.stop.reason).toMatch(/main conflicts/);
		expect(waveGates(run).at(-1)).toMatchObject({
			status: "fail",
			data: { wave: 0, steps: [{ name: "base", ok: false }] },
		});
		expect(run.rows().filter((x) => x.stage === "epic")).toEqual([]);
	},
	LONG,
);

it(
	"S3: Given waveGate with no steps, Then no wave gate runs and portia check says the profile has none",
	async () => {
		run = await fixtureRun({ profile: "waveGate: { steps: [] }," });
		const c = await run.portia("check", PARENT);
		expect(c.out).toMatch(/the profile has no wave gate/);

		await toWave1(run);
		const d = await run.drive();
		expect(d.result?.stop.kind, d.err).toBe("epic-ready");
		expect(waveGates(run)).toEqual([]);
	},
	LONG,
);
