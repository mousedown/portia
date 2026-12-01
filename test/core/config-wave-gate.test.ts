import { expect, it } from "vitest";
import { ProfileSchema, testProfile } from "../../src/core/config";

const withEpic = {
	...testProfile(),
	gates: {
		task: [],
		exit: [],
		epic: [
			{ name: "unit", cmd: "bun test", heavy: true, cwd: "root" as const },
			{ name: "e2e", cmd: "bun run e2e", heavy: true, cwd: "root" as const },
		],
	},
};
const { waveGate: _unset, ...noWaveGate } = withEpic;

it("absent, the wave gate runs every epic gate step", () => {
	expect(ProfileSchema.parse(noWaveGate).waveGate).toEqual({
		steps: ["unit", "e2e"],
	});
});

it("waveGate with no steps turns it off", () => {
	expect(
		ProfileSchema.parse({ ...withEpic, waveGate: { steps: [] } }).waveGate,
	).toBeUndefined();
});

it("with no epic gate steps there is no wave gate to run", () => {
	expect(testProfile().waveGate).toBeUndefined();
});

it("named steps are kept as named", () => {
	expect(
		ProfileSchema.parse({ ...withEpic, waveGate: { steps: ["e2e"] } }).waveGate,
	).toEqual({ steps: ["e2e"] });
});

it("the stall, questions, insights and size fields keep today's behaviour unset", () => {
	const p = testProfile();
	expect(p.stall).toEqual({ afterMinutes: 30, jobMinutes: 60 });
	expect(p.questions).toBeUndefined();
	expect(p.insights).toEqual({ file: false, reviewMisses: false });
	expect(p.minChildren).toBeUndefined();
	expect(p.workers).toMatchObject({ probeTimeoutSec: 30, waitMin: 240 });
});
