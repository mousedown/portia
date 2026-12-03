import { expect, it } from "vitest";
import type { Run } from "../../src/core/runs";
import type { RunRow } from "../../src/core/types";
import { insights, renderInsights } from "../../src/insights/report";
import { child, parent } from "../helpers/plan";

const at = (minute: number) =>
	new Date(
		Date.parse("2026-10-01T09:00:00.000Z") + minute * 60_000,
	).toISOString();

function run(key: string, rows: Omit<RunRow, "at">[]): Run {
	return {
		key,
		dir: "",
		rows: rows.map((r, i) => ({ at: at(i), ...r })),
		skipped: 0,
		plan: { ...parent([child("ACME-2")]), key },
		source: "plan",
		warnings: [],
	};
}

const gated = run("ACME-100", [
	{
		child: "ACME-100",
		attempt: 0,
		stage: "wave-gate",
		status: "pass",
		data: {
			wave: 0,
			tip: "a",
			steps: [
				{ name: "unit", ok: true },
				{ name: "e2e", ok: true },
			],
		},
	},
]);
const ungated = run("ACME-200", [
	{ child: "ACME-2", attempt: 1, stage: "landed", status: "landed" },
]);

it("counts the runs a wave gate ran in, so one that caught nothing is told from one that never ran", () => {
	const r = insights([gated, ungated]);
	expect(r.totals.waveGateRuns).toBe(1);
	expect(r.totals.waveGateFailures).toBe(0);
	expect(JSON.stringify(r)).not.toContain("ACME");
	expect(renderInsights(r)).toContain("ran in 1 of 2 run(s)");
});

it("lists each run's wave gates and their steps when detailed", () => {
	const r = insights([gated, ungated], true);
	expect(r.detail?.waveGates).toEqual([
		{ run: "ACME-100", ran: [{ wave: 0, steps: ["unit", "e2e"], ok: true }] },
		{ run: "ACME-200", ran: [] },
	]);
	const text = renderInsights(r);
	expect(text).toContain("ACME-100 wave gates: wave 0 passed (unit, e2e)");
	expect(text).toContain("ACME-200 wave gates: none ran");
});
