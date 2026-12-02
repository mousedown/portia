import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../core/atomic";
import type { Exec } from "../core/exec";
import { RUN_REPO_FILE, repoOfMark } from "../core/run-repo";
import { portiaHome } from "../core/rundir";
import { readRows } from "../core/runlog";
import type { RunRow } from "../core/types";

export const MISS_KINDS = [
	"missing-test",
	"error-handling",
	"contract",
	"migration",
	"authorisation",
	"i18n",
	"accessibility",
	"duplication",
	"docs",
	"other",
] as const;
export type MissKind = (typeof MISS_KINDS)[number];

/** Something found after the child review passed a change. */
export interface Miss {
	child: string;
	file: string;
	kind: MissKind;
	/** Where it was found: `outside-review`, `epic-gate` or `follow-up`. */
	source: "outside-review" | "epic-gate" | "follow-up";
	text: string;
}

export const MISSES_FILE = "misses.json";

/** Days after a child lands in which a fix or revert touching its files counts as a miss. */
export const FOLLOW_UP_DAYS = 14;
/** A kind missed on this many epics becomes a named check in the review brief. */
export const REPEAT_EPICS = 2;
const EXAMPLES = 3;

const PATTERNS: [MissKind, RegExp][] = [
	["missing-test", /\b(tests?|spec|coverage|untested)\b/i],
	["migration", /\b(migrat\w*|schema|backfill)\b/i],
	["authorisation", /\b(auth\w*|permission|access control|forbidden|rbac)\b/i],
	["i18n", /\b(i18n|l10n|locali[sz]\w*|translat\w*)\b/i],
	["accessibility", /\b(a11y|accessib\w*|aria|screen reader|alt text)\b/i],
	["duplication", /\b(duplicat\w*|copy-?paste\w*|already exists|reuse)\b/i],
	["contract", /\b(contract|api|breaking|signature|interface|typings?)\b/i],
	[
		"error-handling",
		/\b(errors?|exceptions?|throws?|catch|null|undefined|crash\w*|fail\w*)\b/i,
	],
	["docs", /\b(docs?|documentation|readme|comment|jsdoc)\b/i],
];

/** The kind a miss falls under, from what was said about it; `other` when nothing fits. */
export function classifyMiss(text: string): MissKind {
	return PATTERNS.find(([, re]) => re.test(text))?.[0] ?? "other";
}

interface Stored {
	repo?: string;
	misses: Miss[];
}

const missKey = (m: Miss) => [m.child, m.file, m.source, m.text].join("\u0000");

function readJson(file: string): unknown {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

/** The misses recorded in one run directory. */
export function readMisses(dir: string): Miss[] {
	const s = readJson(join(dir, MISSES_FILE)) as Stored | undefined;
	return Array.isArray(s?.misses) ? s.misses : [];
}

const lines = (s: string) =>
	s
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);

async function out(
	exec: Exec,
	cmd: string,
	args: string[],
	cwd?: string,
): Promise<string> {
	try {
		const r = await exec(cmd, args, cwd ? { cwd } : {});
		return r.code === 0 ? r.stdout : "";
	} catch {
		return "";
	}
}

/** The files `base..head` changed. */
async function changedFiles(
	exec: Exec,
	base: string,
	head: string,
	cwd?: string,
): Promise<string[]> {
	return lines(
		await out(exec, "git", ["diff", "--name-only", `${base}..${head}`], cwd),
	);
}

async function outsideComments(
	exec: Exec,
	pr: number,
	cwd?: string,
): Promise<{ path: string; body: string }[]> {
	const text = await out(
		exec,
		"gh",
		["api", `repos/{owner}/{repo}/pulls/${pr}/comments`, "--paginate"],
		cwd,
	);
	try {
		const all = JSON.parse(text) as {
			path?: unknown;
			body?: unknown;
			user?: { login?: unknown; type?: unknown };
		}[];
		return all.flatMap((c) =>
			typeof c.path === "string" &&
			typeof c.body === "string" &&
			c.user?.type !== "Bot"
				? [{ path: c.path, body: c.body.trim() }]
				: [],
		);
	} catch {
		return [];
	}
}

/** Commits after `since` whose subject says fix or revert, with the files each touched. */
async function followUps(
	exec: Exec,
	since: Date,
	until: Date,
	cwd?: string,
): Promise<{ subject: string; files: string[] }[]> {
	const text = await out(
		exec,
		"git",
		[
			"log",
			`--since=${since.toISOString()}`,
			`--until=${until.toISOString()}`,
			"--format=%x01%h%x09%s",
			"--name-only",
		],
		cwd,
	);
	return text.split("\u0001").flatMap((block) => {
		const [head = "", ...files] = lines(block);
		const subject = head.split("\t")[1] ?? "";
		return /^(fix|revert)\b/i.test(subject) ? [{ subject, files }] : [];
	});
}

const gateText = (r: RunRow) => JSON.stringify(r.data ?? {});

/**
 * What was found after the child review passed each landed child in the run at `dir`:
 * outside review comments on the epic PR, epic gate failures that name its files, and
 * fixes or reverts touching them soon after it landed. Recorded in the run directory;
 * gathering again adds only what is new, and a source that cannot be read this time
 * leaves what it said before.
 */
export async function collectMisses(
	dir: string,
	o: { exec: Exec; now?: number; cwd?: string },
): Promise<Miss[]> {
	const { rows } = readRows(dir);
	const epicPr = (readJson(join(dir, "epic.json")) as { epicPr?: unknown })
		?.epicPr;
	const repo = repoOfMark(readJson(join(dir, RUN_REPO_FILE)));
	const now = o.now ?? Date.now();
	const passed = rows.filter(
		(r) => r.stage === "review" && r.status === "clean",
	);
	const landed = new Map(
		rows.filter((r) => r.stage === "landed").map((r) => [r.child, r]),
	);
	const comments =
		typeof epicPr === "number"
			? await outsideComments(o.exec, epicPr, o.cwd)
			: [];
	const failures = rows.filter(
		(r) => r.stage === "epic" && r.status === "fail",
	);
	const misses = new Map(readMisses(dir).map((m) => [missKey(m), m]));
	const add = (m: Miss) => misses.set(missKey(m), m);
	for (const child of landed.keys()) {
		const review = passed.filter((r) => r.child === child).at(-1);
		const base = review?.data?.base;
		const head = review?.data?.head;
		if (typeof base !== "string" || typeof head !== "string") continue;
		const files = await changedFiles(o.exec, base, head, o.cwd);
		const at = Date.parse((landed.get(child) as RunRow).at);
		const follow = Number.isNaN(at)
			? []
			: await followUps(
					o.exec,
					new Date(at),
					new Date(Math.min(now, at + FOLLOW_UP_DAYS * 86_400_000)),
					o.cwd,
				).then((all) =>
					// The epic's own squash merge is the change itself, not a follow-up to it.
					all.filter((f) => !f.subject.endsWith(`(#${epicPr})`)),
				);
		for (const file of files) {
			for (const c of comments)
				if (c.path === file)
					add({
						child,
						file,
						kind: classifyMiss(c.body),
						source: "outside-review",
						text: c.body,
					});
			for (const f of failures) {
				const text = gateText(f);
				if (text.includes(file))
					add({
						child,
						file,
						kind: classifyMiss(text),
						source: "epic-gate",
						text: `epic gate failed: ${firstStep(f)}`,
					});
			}
			for (const f of follow)
				if (f.files.includes(file))
					add({
						child,
						file,
						kind: classifyMiss(f.subject),
						source: "follow-up",
						text: f.subject,
					});
		}
	}
	const found = [...misses.values()];
	writeFileAtomic(
		join(dir, MISSES_FILE),
		`${JSON.stringify({ ...(repo ? { repo } : {}), misses: found })}\n`,
	);
	return found;
}

/** Collects every run of `repo` that has landed a child; another repository's runs are left alone. */
export async function collectRepoMisses(
	runs: { dir: string; rows: RunRow[] }[],
	o: { repo: string; exec: Exec; cwd?: string; now?: number },
): Promise<void> {
	for (const r of runs)
		if (repoOf(r.dir) === o.repo && r.rows.some((x) => x.stage === "landed"))
			await collectMisses(r.dir, o);
}

function firstStep(r: RunRow): string {
	const steps = Array.isArray(r.data?.steps)
		? (r.data.steps as { name?: unknown; ok?: unknown }[])
		: [];
	return String(steps.find((s) => s?.ok === false)?.name ?? "unknown");
}

/** The repository a run directory belongs to. */
export function repoOf(dir: string): string | undefined {
	return (
		repoOfMark(readJson(join(dir, RUN_REPO_FILE))) ??
		(readJson(join(dir, MISSES_FILE)) as Stored | undefined)?.repo
	);
}

/** Every recorded run's misses under `home`, with the run and the repository it belongs to. */
export function recordedMisses(
	home = portiaHome(),
): { run: string; repo: string; misses: Miss[] }[] {
	const runs = join(home, "runs");
	if (!existsSync(runs)) return [];
	return readdirSync(runs).flatMap((run) => {
		const dir = join(runs, run);
		const repo = repoOf(dir);
		const misses = readMisses(dir);
		return repo && misses.length ? [{ run, repo, misses }] : [];
	});
}

/** Misses by kind for one repository: how many, on how many epics, with the examples. */
export interface KindTotal {
	kind: MissKind;
	count: number;
	epics: number;
	examples: Miss[];
}

export function missesByKind(
	recorded: ReturnType<typeof recordedMisses>,
): Map<string, KindTotal[]> {
	const out = new Map<string, KindTotal[]>();
	for (const repo of new Set(recorded.map((r) => r.repo))) {
		const mine = recorded.filter((r) => r.repo === repo);
		const totals = MISS_KINDS.flatMap((kind) => {
			const hits = mine.flatMap((r) =>
				r.misses.filter((m) => m.kind === kind).map((m) => ({ run: r.run, m })),
			);
			return hits.length
				? [
						{
							kind,
							count: hits.length,
							epics: new Set(hits.map((h) => h.run)).size,
							examples: hits.slice(0, EXAMPLES).map((h) => h.m),
						},
					]
				: [];
		});
		out.set(
			repo,
			totals.sort((a, b) => b.count - a.count),
		);
	}
	return out;
}

/**
 * The text the next child review in `repo` is given: a named check for every kind missed
 * on two or more epics, with examples. Empty when there is none.
 */
export function reviewBrief(repo: string, o: { home?: string } = {}): string {
	const totals = missesByKind(recordedMisses(o.home)).get(repo) ?? [];
	const repeated = totals.filter((t) => t.epics >= REPEAT_EPICS);
	if (!repeated.length) return "";
	return [
		"Checks this repository's past reviews missed (found after review passed the change):",
		...repeated.flatMap((t) => [
			`- ${t.kind}: missed on ${t.epics} epics. Check for it explicitly. Examples:`,
			...t.examples.map((m) => `  - ${m.file}: ${m.text.replace(/\s+/g, " ")}`),
		]),
	].join("\n");
}
