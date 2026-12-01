import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testProfile } from "../../src/core/config";
import { appendRow } from "../../src/core/runlog";
import type { RunRow } from "../../src/core/types";
import { withLock } from "../../src/gate/lock";
import { LAND_LOCK } from "../../src/land/integration";
import { child, parent, spine } from "../helpers/plan";

const plan = parent([spine(), child("ACME-2")]);
// 300 ms: a job busy that long is past the profile's limit.
const JOB_MINUTES = 0.005;
const LIMIT_MS = JOB_MINUTES * 60_000;

const h = vi.hoisted(() => ({
	dir: "",
	land: undefined as unknown as (signal?: AbortSignal) => Promise<unknown>,
}));

vi.mock("../../src/cli/context", async (orig) => ({
	...(await orig<typeof import("../../src/cli/context")>()),
	cliContext: async () => ({
		repoRoot: "/unused",
		profile: {
			...testProfile(),
			stall: { afterMinutes: 30, jobMinutes: JOB_MINUTES },
		},
	}),
	loadForCli: async () => ({ plan, dir: h.dir, files: [] }),
}));

vi.mock("../../src/drive/steps", async (orig) => {
	const mod = await orig<typeof import("../../src/drive/steps")>();
	const { landCommand } = await import("../../src/cli/commands/land");
	return {
		...mod,
		call: async (
			cmd: unknown,
			_args: string[],
			signal?: AbortSignal,
		): Promise<unknown> => {
			if (cmd === landCommand) {
				const json = await h.land(signal);
				return { code: 0, out: [], err: "", json };
			}
			return { code: 0, out: [], err: "", json: { actions: [] } };
		},
	};
});

const { drive } = await import("../../src/drive/run");

const row = (child: string, o: Partial<RunRow>) =>
	appendRow(h.dir, { child, attempt: 1, ...o } as RunRow);

beforeEach(() => {
	h.dir = mkdtempSync(join(tmpdir(), "portia-drive-"));
	row("ACME-1", { stage: "dispatched" });
	row("ACME-1", { stage: "result", status: "done", data: { head: "a" } });
	row("ACME-1", {
		stage: "signoff",
		status: "approved",
		data: { by: "person" },
	});
	row("ACME-1", { stage: "landed", status: "landed" });
	row("ACME-2", { stage: "dispatched" });
	row("ACME-2", { stage: "result", status: "done", data: { head: "b" } });
});
afterEach(() => vi.restoreAllMocks());

it("aborts a land past stall.jobMinutes, and reports the cancelled child without hanging", async () => {
	let signal: AbortSignal | undefined;
	h.land = (s) => {
		signal = s;
		return new Promise((res) =>
			s?.addEventListener("abort", () =>
				res({ status: "failed", reason: "the land was cancelled" }),
			),
		);
	};
	const r = await drive("ACME-0");
	expect(signal?.aborted).toBe(true);
	expect(r.stop.kind).toBe("error");
	expect(JSON.stringify(r.stop)).toContain("cancelled the land of ACME-2");
	expect(JSON.stringify(r.stop)).toContain("stall.jobMinutes");
});

it("records a land that finishes as its deadline passes instead of stopping on it", async () => {
	let signal: AbortSignal | undefined;
	h.land = (s) => {
		signal = s;
		return new Promise((res) =>
			setTimeout(() => {
				row("ACME-2", { stage: "landed", status: "landed" });
				// Settles a moment after the wake that finds the job overdue.
				setImmediate(() => res({ status: "landed", sha: "b" }));
			}, LIMIT_MS),
		);
	};
	const r = await drive("ACME-0");
	expect(signal?.aborted).toBe(false);
	expect(JSON.stringify(r.stop)).not.toContain("stall.jobMinutes");
	expect(r.steps.some((s) => s.step === "land" && s.ok)).toBe(true);
});

it("stops naming the land that is still overdue after the yield, and a cancelled land is not recorded landed", async () => {
	h.land = (s) =>
		new Promise((res) =>
			s?.addEventListener("abort", () =>
				res({ status: "failed", reason: "the land was cancelled" }),
			),
		);
	const r = await drive("ACME-0");
	expect(r.stop.kind).toBe("error");
	expect(JSON.stringify(r.stop)).toContain("ACME-2");
	expect(r.steps.some((s) => s.step === "land" && s.ok)).toBe(false);
});

it("does not return while a cancelled land still holds land.lock for a push or merge", async () => {
	let releasedAt = 0;
	let release!: () => void;
	const held = new Promise<void>((r) => {
		release = r;
	});
	let locked!: () => void;
	const taken = new Promise<void>((r) => {
		locked = r;
	});
	// A merge in flight: it holds land.lock and ignores the abort until it is through.
	const merging = withLock(
		h.dir,
		async () => {
			locked();
			await held;
			releasedAt = Date.now();
		},
		{ name: LAND_LOCK },
	);
	await taken;
	h.land = async (s) => {
		await new Promise<void>((r) =>
			s?.addEventListener("abort", () => setTimeout(r, 12_000)),
		);
		release();
		return { status: "failed", reason: "the land was cancelled" };
	};
	const r = await drive("ACME-0");
	const returnedAt = Date.now();
	await merging;
	expect(releasedAt).toBeGreaterThan(0);
	expect(returnedAt).toBeGreaterThanOrEqual(releasedAt);
	expect(JSON.stringify(r.stop)).toContain("cancelled the land of ACME-2");
}, 40_000);
