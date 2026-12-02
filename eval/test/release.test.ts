import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkRelease, figuresFor, releaseCheck } from "../src/release";
import { aggregate, markdown } from "../src/report";
import { loadSuite } from "../src/suite";
import { emptyScores, type RunResult } from "../src/types";
import { fileVoidIssue } from "../src/void-issue";

const suite = loadSuite(join(import.meta.dir, "../suites/v1/suite.json"));

const run = (epic: string, n: number, voided = false): RunResult => {
	const scores = emptyScores();
	scores.correctness.passRate = 1;
	scores.cost.tokens = epic === "ACME-400" ? 100 : 300;
	return {
		schema: 1,
		suite: "v1",
		arm: "portia",
		repo: "acme-shop",
		epic,
		n,
		startedAt: "2026-12-01T08:00:00Z",
		finishedAt: "2026-12-01T09:00:00Z",
		artifacts: "",
		exitCode: 0,
		tools: { portia: { sha: "abc123" } },
		scores,
		...(voided ? { void: { reason: "crash", at: "2026-12-01" } } : {}),
	};
};
const three = ["ACME-400", "ACME-500"].flatMap((e) =>
	[1, 2, 3, 4, 5].map((n) => run(e, n)),
);

function releases(figures: Record<string, [number, number]>) {
	const dir = mkdtempSync(join(tmpdir(), "eval-releases-"));
	for (const [version, [passRate, tokens]] of Object.entries(figures))
		writeFileSync(
			join(dir, `${version}.json`),
			JSON.stringify({ version, suite: "v1", sha: "a", passRate, tokens }),
		);
	return dir;
}

describe("releaseCheck", () => {
	it("allows tokens up to the margin", () => {
		const last = { passRate: 1, tokens: 100 };
		expect(releaseCheck(last, { passRate: 1, tokens: 110 }).ok).toBe(true);
		expect(releaseCheck(last, { passRate: 1, tokens: 112 }).ok).toBe(false);
	});
});

describe("checkRelease", () => {
	it("compares with the latest earlier version, by number", () => {
		const dir = releases({
			"0.9.0": [1, 100],
			"0.10.0": [0.5, 100],
			"0.11.0": [0.75, 100],
		});
		expect(checkRelease(dir, "0.11.0")).toMatchObject({
			ok: true,
			note: "compared with 0.10.0",
		});
		expect(checkRelease(dir, "0.10.0").ok).toBe(false);
	});

	it("passes before any figures, and fails a release missing them after", () => {
		const first = checkRelease(releases({}), "0.1.0");
		expect(first.ok).toBe(true);
		expect(first.note).toContain(
			"release.ts record suites/v1/suite.json --version 0.1.0",
		);
		expect(checkRelease(releases({ "0.1.0": [1, 1] }), "0.2.0").ok).toBe(false);
	});
});

describe("figuresFor", () => {
	it("is the mean of the epics' means", () => {
		expect(figuresFor(three, suite, "abc")).toEqual({
			passRate: 1,
			tokens: 200,
		});
	});

	it("refuses one void in ten, or too few runs", () => {
		expect(() =>
			figuresFor([...three.slice(1), run("ACME-400", 9, true)], suite, "abc"),
		).toThrow("not counted");
		expect(() => figuresFor(three.slice(3), suite, "abc")).toThrow("2 run(s)");
	});
});

describe("voids", () => {
	it("mark the report not counted from one in ten", () => {
		const rs = [...three.slice(1), run("ACME-400", 9, true)];
		expect(markdown(aggregate(rs, "v1"))).toContain("Not counted");
		expect(markdown(aggregate(three, "v1"))).not.toContain("Not counted");
	});

	it("file an issue with the run's log", async () => {
		const artifacts = mkdtempSync(join(tmpdir(), "eval-log-"));
		writeFileSync(join(artifacts, "eval.log"), "the session was cut off\n");
		let sent: string[] = [];
		const url = await fileVoidIssue(
			{ ...run("ACME-400", 1, true), artifacts },
			"o/r",
			async (cmd) => {
				sent = cmd;
				return { exitCode: 0, stdout: "https://x/1\n", stderr: "" };
			},
		);
		expect(url).toBe("https://x/1");
		expect(sent.slice(0, 5)).toEqual([
			"gh",
			"issue",
			"create",
			"--repo",
			"o/r",
		]);
		expect(sent.at(-1)).toContain("the session was cut off");
	});
});
