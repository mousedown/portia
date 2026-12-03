import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	CHILDREN,
	fixtureRun,
	PARENT,
	type Run,
	releaseModule,
} from "./support";

let run: Run | undefined;
afterEach(async () => {
	await run?.done();
	run = undefined;
});

it("S6: Given an epic below the profile's size threshold, Then plan stops with the reason and force runs it", async () => {
	// The fixture epic has three children; the profile wants five before Portia is worth it.
	run = await fixtureRun({ profile: "minChildren: 5," });
	const out = join(run.root, "context.json");

	const stopped = await run.portia("plan", "context", PARENT, "--out", out);
	expect(stopped.code).not.toBe(0);
	const said = `${stopped.out}\n${stopped.err}`;
	expect(said).toMatch(/small enough to run without Portia/);
	expect(said).toContain(String(CHILDREN.length));
	expect(said).toContain("minChildren");
	expect(existsSync(out)).toBe(false);

	const forced = await run.portia(
		"plan",
		"context",
		PARENT,
		"--out",
		out,
		"--force",
	);
	expect(forced.code, forced.err).toBe(0);
	expect(existsSync(out)).toBe(true);
}, 120_000);

it("S6: Given a release whose eval pass rate is below the last release's, Then its check fails", async () => {
	const { releaseCheck } = await releaseModule();
	const last = { passRate: 0.9, tokens: 2_000_000 };

	const worse = releaseCheck(last, { passRate: 0.8, tokens: 2_000_000 });
	expect(worse.ok).toBe(false);
	expect(worse.reasons.join("\n")).toMatch(/pass rate/);

	expect(releaseCheck(last, { passRate: 0.9, tokens: 2_000_000 }).ok).toBe(
		true,
	);
	expect(releaseCheck(last, { passRate: 1, tokens: 1_500_000 }).ok).toBe(true);

	// Tokens up by more than the margin fail it too.
	const costlier = releaseCheck(
		last,
		{ passRate: 0.9, tokens: 2_500_000 },
		{ tokens: 0.1 },
	);
	expect(costlier.ok).toBe(false);
	expect(costlier.reasons.join("\n")).toMatch(/tokens/);
});
