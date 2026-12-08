import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { expect, it } from "vitest";
import { testProfile } from "../../src/core/config";
import type { ChildPlan } from "../../src/core/types";
import { designCheck } from "../../src/design/check";
import { designDir, writeFrame } from "../../src/design/store";
import { readDesignWaiver, writeDesignWaiver } from "../../src/design/waiver";
import { fakeExec } from "../helpers/fake-exec";

const designed = (dir: string, key: string) => {
	const png = PNG.sync.write(new PNG({ width: 4, height: 4 }));
	writeFrame(
		dir,
		key,
		{ name: "f1", width: 4, height: 4, source: "canvas" },
		png,
		[],
	);
	return {
		key,
		design: "https://x route=/discover persona=ghost frames=f1",
	} as ChildPlan;
};

const ctxFor = (dir: string) => {
	const { exec, calls } = fakeExec();
	return {
		calls,
		ctx: {
			exec,
			profile: testProfile(),
			dir,
			env: {
				worktree: dir,
				branch: "portia/ACME-3",
				db: "",
				port: 0,
				envFile: join(dir, ".env"),
			},
		},
	};
};

it("passes a waived design check as waived, never as a PASS, without running playwright", async () => {
	const dir = mkdtempSync(join(tmpdir(), "portia-waiver-"));
	const child = designed(dir, "ACME-3");
	writeDesignWaiver(
		dir,
		"ACME-3",
		"route cannot be opened in this run",
		new Date("2026-12-03T20:00:00Z"),
	);
	const { ctx, calls } = ctxFor(dir);

	const r = await designCheck(child, ctx);

	expect(r).toEqual({
		ok: true,
		tail: "design check waived by person on 2026-12-03T20:00:00.000Z (never a PASS): route cannot be opened in this run",
	});
	expect(calls.some((c) => c.args.includes("playwright"))).toBe(false);
});

it("still refuses an unmapped persona when nothing was waived", async () => {
	const dir = mkdtempSync(join(tmpdir(), "portia-waiver-"));
	const child = designed(dir, "ACME-4");
	const { ctx } = ctxFor(dir);

	const r = await designCheck(child, ctx);

	expect(r.ok).toBe(false);
});

it("ignores a waiver with no reason or not made by a person", () => {
	const dir = mkdtempSync(join(tmpdir(), "portia-waiver-"));
	designed(dir, "ACME-5");
	writeFileSync(
		join(designDir(dir, "ACME-5"), "waiver.json"),
		JSON.stringify({ by: "worker", reason: "x", at: "t" }),
	);
	expect(readDesignWaiver(dir, "ACME-5")).toBeUndefined();
	writeFileSync(
		join(designDir(dir, "ACME-5"), "waiver.json"),
		JSON.stringify({ by: "person", reason: "  ", at: "t" }),
	);
	expect(readDesignWaiver(dir, "ACME-5")).toBeUndefined();
});
