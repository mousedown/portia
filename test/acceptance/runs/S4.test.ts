import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { useTracker } from "../../../src/cli/context";
import { runCli } from "../../../src/cli/main";
import { runLog } from "../support";
import { FilingTracker } from "./support";

const FIXTURE_PROFILE = join(
	import.meta.dirname,
	"../../e2e/fixture-repo/portia.config.ts",
);
const FAILING = "error: expect(received).toBe(expected) in test/a.test.ts";

const saved = {
	home: process.env.PORTIA_HOME,
	profile: process.env.PORTIA_PROFILE,
};
let root: string;
let tracker: FilingTracker;
let restore: () => void;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "portia-s4-"));
	process.env.PORTIA_HOME = join(root, "home");
	tracker = new FilingTracker();
	restore = useTracker(tracker);
});
afterEach(() => {
	restore();
	for (const [k, v] of [
		["PORTIA_HOME", saved.home],
		["PORTIA_PROFILE", saved.profile],
	] as const)
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
});

/** The fixture's profile with `fields` added, as the profile Portia loads. */
function profile(fields: string) {
	const text = readFileSync(FIXTURE_PROFILE, "utf8");
	const end = text.lastIndexOf("};");
	const file = join(root, `profile-${Math.random().toString(36).slice(2)}.ts`);
	writeFileSync(file, `${text.slice(0, end)}\t${fields}\n${text.slice(end)}`);
	process.env.PORTIA_PROFILE = file;
}

/**
 * A finished run whose child failed its task gate on `test` once, at 400,000 tokens and
 * 30 minutes, then passed and landed; the epic gate passed.
 */
function finishedRun(key: string, n: number) {
	const child = `GH-${n + 1}`;
	const { add } = runLog(String(process.env.PORTIA_HOME), key);
	add(0, child, 1, "dispatched");
	add(29, child, 0, "gate", {
		status: "fail",
		data: {
			kind: "task",
			steps: [
				{ name: "lint", ok: true },
				{ name: "test", ok: false, tail: `${FAILING}\n  at a.test.ts:3` },
			],
		},
	});
	add(30, child, 1, "result", {
		status: "failed",
		tokens: 400_000,
		data: { message: `gate failed: test\n${FAILING}` },
	});
	add(30, child, 1, "decision", {
		status: "retry",
		data: { kind: "failure", by: "rule", answer: "retry" },
	});
	add(31, child, 2, "dispatched");
	add(40, child, 2, "result", { status: "done", tokens: 50_000 });
	add(41, child, 2, "landed", {
		status: "landed",
		data: { pr: 1, sha: "a1", onto: "b0" },
	});
	add(50, key, 0, "epic", { status: "pass", data: { steps: [] } });
	return child;
}

async function portia(...argv: string[]) {
	const out: string[] = [];
	const err: string[] = [];
	const code = await runCli(argv, {
		out: (s) => out.push(s),
		err: (s) => err.push(s),
	});
	return { code, out: out.join("\n"), err: err.join("\n") };
}

it("S4: Given a finished run with a cause over the filing threshold and filing turned on, Then one issue is filed with its evidence, and a later run with the same cause comments on it instead", async () => {
	profile("insights: { file: true, fileAbove: { tokens: 100_000 } },");
	const child = finishedRun("GH-100", 100);

	const first = await portia("insights", "GH-100", "--file");
	expect(first.code, first.err).toBe(0);
	expect(tracker.filed).toHaveLength(1);
	const issue = tracker.filed[0];
	// The evidence: the cause and its step, the child and attempt, the failing step's first
	// line, and the run's figures.
	expect(`${issue?.summary}\n${issue?.description}`).toContain("test");
	expect(issue?.description).toContain("GH-100");
	expect(issue?.description).toContain(child);
	expect(issue?.description).toContain(FAILING);
	expect(issue?.description).toMatch(/400,000|400000/);

	finishedRun("GH-200", 200);
	const second = await portia("insights", "GH-200", "--file");
	expect(second.code, second.err).toBe(0);
	expect(tracker.filed).toHaveLength(1);
	const comments = tracker.comments(String(issue?.key));
	expect(comments).toHaveLength(1);
	expect(comments[0]).toContain("GH-200");
});

it("S4: Given filing off, Then insights --file prints what it would file and files nothing", async () => {
	profile("insights: { fileAbove: { tokens: 100_000 } },");
	finishedRun("GH-100", 100);

	const r = await portia("insights", "GH-100", "--file");
	expect(r.code, r.err).toBe(0);
	expect(r.out).toMatch(/would file/i);
	expect(r.out).toContain("test");
	expect(tracker.filed).toEqual([]);
	expect(tracker.writes).toEqual([]);
});
