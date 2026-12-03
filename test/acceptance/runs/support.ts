// Shared by the run scenarios (L1-L5, S1-S6): the drive fixture run with workers whose
// behaviour each test picks, a tracker that can file issues, and loaders for the modules
// a child of the epic adds, so a spec can name them before they exist.
import { execFileSync, spawn } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { must, spawnExec } from "../../../src/core/exec";
import { runPath } from "../../../src/core/rundir";
import type { RunRow } from "../../../src/core/types";
import type { TrackerIssue } from "../../../src/plan/tracker";
import { FakeTracker } from "../../support/fake-tracker";
import { type DriveRun, driveRun, PARENT } from "../drive-support";

export { CHILDREN, landedOrder, PARENT, SPINE, WAVE1 } from "../drive-support";

const DRIVE_WORKER = join(import.meta.dirname, "../drive-worker.ts");
const SRC = join(import.meta.dirname, "../../../src");
const EVAL = join(import.meta.dirname, "../../../eval/src");

/**
 * What one child's detached worker does in place of the model. Unset, it does the scripted
 * work of `drive-worker.ts` and finishes.
 * - `hang`: it never finishes and never writes anything ("first": only on attempt 1).
 * - `ask`: it parks with these questions, each with options and a recommendation, until its
 *   brief contains `unless`; then it does the scripted work. `unless` is the first option
 *   and the one recommended. One question is returned as
 *   the result's `question`, several as its `questions`.
 */
export type Behaviour =
	| { hang: "always" | "first" }
	| { ask: string[]; unless: string };

const WORKER_SCRIPT = `
import { spawnSync, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
const brief = readFileSync(0, "utf8");
const child = /You are a worker for ([A-Z][A-Z0-9]*-\\d+)/.exec(brief)?.[1] ?? "";
const resultFile = /write the same object to \`([^\`]+)\`/.exec(brief)?.[1] ?? "";
const attempt = Number(/-(\\d+)\\.json$/.exec(resultFile)?.[1] ?? 0);
const b = JSON.parse(process.env.RUNS_WORKER ?? "{}")[child] ?? {};
if (b.hang === "always" || (b.hang === "first" && attempt === 1)) {
	setInterval(() => {}, 60_000);
} else if (b.ask && !brief.includes(b.unless)) {
	const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	const asked = b.ask.map((question) => ({ question, options: [b.unless, "Something else"], recommended: 0 }));
	const text = JSON.stringify({
		child,
		head,
		status: "parked",
		gates: { task: "pass", exit: "pass" },
		evidence: {},
		...(asked.length === 1 ? asked[0] : { questions: asked }),
	});
	writeFileSync(resultFile, text);
	console.log(JSON.stringify({ type: "result", result: text, usage: {} }));
} else {
	const r = spawnSync("bun", [${JSON.stringify(DRIVE_WORKER)}], {
		input: brief,
		stdio: ["pipe", "inherit", "inherit"],
	});
	process.exit(r.status ?? 1);
}
`;

export interface Run extends DriveRun {
	/** The bare repository standing in for GitHub. */
	origin: string;
	/** Adds profile fields (TypeScript object members) to the fixture's `portia.config.ts`. */
	profile(fields: string): void;
	/** Commits `files` onto main on origin, as another PR merging there would; returns the commit. */
	pushMain(files: Record<string, string>, message: string): Promise<string>;
	git(cwd: string, ...args: string[]): Promise<string>;
	/** Starts `child`'s worker as drive does: env up, dispatch, worker start. Returns the attempt. */
	start(child: string): Promise<number>;
}

const git = async (cwd: string, ...args: string[]) =>
	(await must(spawnExec, "git", args, { cwd })).trim();

/** Every worker this run started, stopped with its process group. */
function stopWorkers(dir: string) {
	if (!existsSync(dir)) return;
	for (const f of readdirSync(dir))
		if (/^worker-[A-Z][A-Z0-9]*-\d+\.json$/.test(f))
			try {
				const pid = Number(JSON.parse(readFileSync(join(dir, f), "utf8")).pid);
				for (const target of [-pid, pid])
					try {
						process.kill(target, "SIGKILL");
					} catch {}
			} catch {}
}

/**
 * Every process whose command line names the run's directory: each worker any drive of the
 * run started, by any attempt, including one a drive the test gave up on started late.
 */
function stopStragglers(root: string) {
	let out = "";
	try {
		out = execFileSync("pgrep", ["-f", root], { encoding: "utf8" });
	} catch {}
	for (const pid of out.split("\n").map(Number))
		if (pid > 0 && pid !== process.pid) kill(pid);
}

/**
 * The drive fixture run (parent GH-1, spine GH-2, GH-3 and GH-4 in wave 1) with detached
 * workers behaving as `workers` says, and `profile` added to its profile.
 */
export async function fixtureRun(
	o: {
		workers?: Record<string, Behaviour>;
		profile?: string;
		/** More fields of the profile's `workers`, e.g. `waitMin: 0.05`. */
		workerFields?: string;
	} = {},
): Promise<Run> {
	const run = await driveRun({ workers: "subagent" });
	const root = run.root;
	const script = join(root, "runs-worker.ts");
	writeFileSync(script, WORKER_SCRIPT);
	const saved = process.env.RUNS_WORKER;
	process.env.RUNS_WORKER = JSON.stringify(o.workers ?? {});
	const config = join(run.repo, "portia.config.ts");
	const profile = (fields: string) => {
		const text = readFileSync(config, "utf8");
		const end = text.lastIndexOf("};");
		writeFileSync(
			config,
			`${text.slice(0, end)}\t${fields}\n${text.slice(end)}`,
		);
	};
	profile(
		`workers: { mode: "detached" as const, command: "bun", args: [${JSON.stringify(script)}]${o.workerFields ? `, ${o.workerFields}` : ""} },`,
	);
	if (o.profile) profile(o.profile);
	const origin = join(root, "origin.git");
	const done = run.done;
	return {
		...run,
		origin,
		profile,
		git,
		async pushMain(files, message) {
			const clone = mkdtempSync(join(tmpdir(), "portia-main-"));
			await git(tmpdir(), "clone", "-q", "-b", "main", origin, clone);
			await git(clone, "config", "user.email", "fixture-main@example.com");
			await git(clone, "config", "user.name", "Fixture main");
			for (const [path, text] of Object.entries(files))
				writeFileSync(join(clone, path), text);
			await git(clone, "add", "-A");
			await git(clone, "commit", "-q", "-m", message);
			await git(clone, "push", "-q", "origin", "HEAD:main");
			return git(clone, "rev-parse", "HEAD");
		},
		async start(child) {
			const ok = async (...argv: string[]) => {
				const r = await run.portia(...argv);
				if (r.code !== 0)
					throw new Error(
						`portia ${argv.join(" ")} exited ${r.code}\n${r.err}`,
					);
				return r.out;
			};
			await ok("env", "up", child, "--parent", PARENT);
			const d = JSON.parse(await ok("dispatch", child, "--parent", PARENT));
			await ok("worker", "start", child, "--parent", PARENT);
			return Number(d.attempt);
		},
		async done() {
			stopWorkers(runPath(PARENT));
			stopStragglers(root);
			if (saved === undefined) delete process.env.RUNS_WORKER;
			else process.env.RUNS_WORKER = saved;
			await done();
		},
	};
}

/** Approves the plan, drives the spine to its specs sign-off and records it. */
export async function toWave1(run: Run): Promise<void> {
	await run.approvePlan();
	const d = await run.drive();
	if (d.result?.stop.kind !== "spec-signoff")
		throw new Error(
			`expected the spine at its sign-off: ${JSON.stringify(d.result?.stop)}\n${d.err}`,
		);
	const s = await run.portia("signoff", "specs", PARENT);
	if (s.code !== 0) throw new Error(s.err);
}

/** Polls `cond` until it holds, or fails naming `what` after `ms`. */
export async function waitFor(
	cond: () => boolean | Promise<boolean>,
	ms: number,
	what: string,
): Promise<void> {
	const end = Date.now() + ms;
	while (!(await cond())) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 200));
	}
}

/** A promise's outcome, or "pending" when it has not settled within `ms`. */
export async function within<T>(
	p: Promise<T>,
	ms: number,
): Promise<{ settled: true; value: T } | { settled: false }> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<{ settled: false }>((r) => {
		timer = setTimeout(() => r({ settled: false }), ms);
	});
	try {
		return await Promise.race([
			p.then((value) => ({ settled: true as const, value })),
			late,
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** The run's `stall` rows: one per stall the sentinel recorded. */
export const stallRows = (rows: RunRow[]) =>
	rows.filter((r) => String(r.stage) === "stall");

/** A process that is still running: the caller kills it. */
export function liveProcess(cmd: string, args: string[]): number {
	const p = spawn(cmd, args, { detached: true, stdio: "ignore" });
	p.unref();
	if (!p.pid) throw new Error(`could not start ${cmd}`);
	return p.pid;
}

/** The pid of a process that has exited, and so is held by nothing. */
export function deadPid(): number {
	const out = execFileSync("sh", ["-c", "sh -c 'echo $$' "], {
		encoding: "utf8",
	});
	return Number(out.trim());
}

/** A process's start time as `ps -o lstart=` gives it, the identity a worker record keeps. */
export const startOf = (pid: number) =>
	execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
		encoding: "utf8",
		env: { ...process.env, LC_ALL: "C", LANG: "C" },
	}).trim();

export const kill = (pid: number) => {
	for (const target of [-pid, pid])
		try {
			process.kill(target, "SIGKILL");
		} catch {}
};

/** An issue the insights filing created: what it was filed with. */
export interface Filed {
	key: string;
	summary: string;
	description: string;
	labels: string[];
}

/**
 * The tracker Portia files its own issues in, as `portia insights --file` uses it:
 * `createIssue` files one and returns its key, `searchIssues` finds the open ones carrying a
 * label, and `comment` adds to one. Every issue filed is kept in `filed`.
 */
export class FilingTracker extends FakeTracker {
	readonly filed: Filed[] = [];
	private next = 900;

	async createIssue(o: {
		summary: string;
		description: string;
		labels?: string[];
	}): Promise<string> {
		const key = `GH-${this.next++}`;
		const labels = o.labels ?? [];
		this.add({
			key,
			summary: o.summary,
			description: o.description,
			blockedBy: [],
			labels,
		});
		this.filed.push({
			key,
			summary: o.summary,
			description: o.description,
			labels,
		});
		return key;
	}

	async searchIssues(o: {
		labels?: string[];
		open?: boolean;
	}): Promise<TrackerIssue[]> {
		const all = await Promise.all(this.filed.map((f) => this.issue(f.key)));
		return all.filter(
			(i) =>
				(o.open === false || !i.done) &&
				(o.labels ?? []).every((l) => i.labels.includes(l)),
		);
	}

	comments(key: string): string[] {
		return this.writes.flatMap((w) =>
			w.kind === "comment" && w.key === key ? [w.text] : [],
		);
	}
}

/**
 * A module a child of the epic adds, loaded by path so this file compiles before it exists.
 * Until it does, the spec fails on this assertion rather than on the import.
 */
async function load<T>(path: string): Promise<T> {
	expect(existsSync(path), `${path} exists`).toBe(true);
	return (await import(/* @vite-ignore */ path)) as T;
}

/** The kinds a review miss is filed under (GH-34). */
export type MissKind =
	| "missing-test"
	| "error-handling"
	| "contract"
	| "migration"
	| "authorisation"
	| "i18n"
	| "accessibility"
	| "duplication"
	| "docs"
	| "other";

/** Something found after the child review passed a change. */
export interface Miss {
	child: string;
	file: string;
	kind: MissKind;
	/** Where it was found: `outside-review`, `epic-gate` or `follow-up`. */
	source: string;
	text: string;
}

/**
 * `src/insights/misses.ts` (GH-34). `collectMisses` gathers what was found after the child
 * review passed each landed child of the run in `dir` (outside review comments on the epic
 * PR read through `exec` as `gh api repos/<owner>/<repo>/pulls/<pr>/comments`, epic gate
 * failures, follow-up fixes), records them in the run directory, and returns them.
 * `reviewBrief` is the text the next child review in `repo` is given: a named check for
 * every kind missed on two or more epics, with examples.
 */
export const missesModule = () =>
	load<{
		collectMisses(
			dir: string,
			o: { exec: import("../../../src/core/exec").Exec; now?: number },
		): Promise<Miss[]>;
		reviewBrief(repo: string, o?: { home?: string }): string;
	}>(join(SRC, "insights/misses.ts"));

/** One release's eval figures, against which the next release is checked (GH-35). */
export interface EvalFigures {
	/** Share of scenarios passed, 0 to 1. */
	passRate: number;
	/** Mean tokens per run. */
	tokens: number;
}

/**
 * `eval/src/release.ts` (GH-35): `releaseCheck` fails a release whose pass rate is below the
 * last release's, or whose tokens rose by more than `margin.tokens` (a share, 0.1 = 10%).
 */
export const releaseModule = () =>
	load<{
		releaseCheck(
			last: EvalFigures,
			current: EvalFigures,
			margin?: { tokens?: number },
		): { ok: boolean; reasons: string[] };
	}>(join(EVAL, "release.ts"));

/** The worker record the run keeps for `child`'s latest attempt. */
export const workerRecord = (child: string) =>
	JSON.parse(
		readFileSync(join(runPath(PARENT), `worker-${child}.json`), "utf8"),
	) as { pid: number; attempt: number };
