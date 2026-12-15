import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChildReviewSpec, Profile } from "../core/config";
import { type Exec, type ExecResult, must } from "../core/exec";
import { PLAN_FILE } from "../core/plan-snapshot";
import { appendRow, readRows } from "../core/runlog";
import type { RunRow } from "../core/types";
import type { WorkerEnv } from "../env/env";
import { parsePlanSnapshot } from "../view/model/snapshot";
import { gateVars, tail } from "./run";

export interface ReviewFinding {
	severity?: string;
	message: string;
	file?: string;
	line?: number;
}
export type ReviewStatus = "clean" | "findings" | "error";

/** How the reason of a land the child review's findings blocked begins. */
const FINDINGS_REASON = "the child review found ";
/**
 * Whether a failure's reason is a child review's findings. Their titles are the reviewer's
 * words about the code, so "secret" or "permission" in them is not a leak or a denial.
 */
export const isReviewFindings = (reason: string) =>
	reason.trimStart().startsWith(FINDINGS_REASON);
export interface ReviewVerdict {
	status: ReviewStatus;
	exit: number;
	timedOut?: boolean;
	findings: ReviewFinding[];
	tail: string;
}

const MAX_FINDINGS = 50;
const str = (v: unknown) =>
	typeof v === "string" && v.trim() ? v.trim() : undefined;

function finding(v: unknown): ReviewFinding | undefined {
	if (typeof v === "string") return str(v) ? { message: v.trim() } : undefined;
	if (!v || typeof v !== "object") return undefined;
	const o = v as Record<string, unknown>;
	const message =
		str(o.message) ?? str(o.title) ?? str(o.body) ?? str(o.summary);
	if (!message) return undefined;
	const severity = str(o.severity) ?? str(o.level) ?? str(o.priority);
	const file = str(o.file) ?? str(o.path);
	const line = Number(o.line);
	return {
		message: message.slice(0, 500),
		...(severity ? { severity } : {}),
		...(file ? { file } : {}),
		...(Number.isInteger(line) && line > 0 ? { line } : {}),
	};
}

function findingsIn(text: string): ReviewFinding[] | undefined {
	try {
		const o = JSON.parse(text) as { findings?: unknown };
		if (!o || typeof o !== "object" || !Array.isArray(o.findings))
			return undefined;
		return o.findings
			.map(finding)
			.filter((f): f is ReviewFinding => f !== undefined);
	} catch {
		return undefined;
	}
}

/**
 * The findings a review printed: its whole stdout as one JSON object with a `findings`
 * array, else the last stdout line that is one. Undefined when it printed none.
 */
export function parseFindings(stdout: string): ReviewFinding[] | undefined {
	const whole = findingsIn(stdout.trim());
	if (whole) return whole;
	const lines = stdout.split("\n").map((l) => l.trim());
	for (const l of lines.reverse())
		if (l.startsWith("{") && l.endsWith("}")) {
			const found = findingsIn(l);
			if (found) return found;
		}
	return undefined;
}

/** The exit code decides: 0 clean, 1 findings, anything else an error. JSON only describes. */
export function verdictOf(r: ExecResult): ReviewVerdict {
	const status: ReviewStatus = r.timedOut
		? "error"
		: r.code === 0
			? "clean"
			: r.code === 1
				? "findings"
				: "error";
	return {
		status,
		exit: r.code,
		...(r.timedOut ? { timedOut: true } : {}),
		findings: (parseFindings(r.stdout) ?? []).slice(0, MAX_FINDINGS),
		tail: tail(`${r.stdout}\n${r.stderr}`),
	};
}

/** How many lines apart two findings in one file may be and still be the same finding. */
const LINE_WINDOW = 10;

/**
 * Whether two findings are the same: keyed by file and a line window, never by their
 * words, which a reviewer rewords from run to run. A finding with no file matches nothing;
 * one with no line matches its whole file.
 */
export function sameFinding(
	a: Pick<ReviewFinding, "file" | "line">,
	b: Pick<ReviewFinding, "file" | "line">,
): boolean {
	if (!a.file || a.file !== b.file) return false;
	if (a.line === undefined || b.line === undefined) return true;
	return Math.abs(a.line - b.line) <= LINE_WINDOW;
}

/** A person's word that a finding at `file` (near `line`) does not block the child's land. */
export interface ReviewWaiver {
	by: "person";
	file: string;
	line?: number;
	reason: string;
	at: string;
}

const waiverFile = (dir: string, child: string) =>
	join(dir, `review-${child}.waivers.json`);

export function readReviewWaivers(dir: string, child: string): ReviewWaiver[] {
	const file = waiverFile(dir, child);
	if (!existsSync(file)) return [];
	const all = JSON.parse(readFileSync(file, "utf8")) as unknown;
	return (Array.isArray(all) ? all : []).filter(
		(w): w is ReviewWaiver =>
			w?.by === "person" &&
			typeof w.file === "string" &&
			w.file !== "" &&
			typeof w.reason === "string" &&
			w.reason.trim() !== "" &&
			(w.line === undefined || Number.isInteger(w.line)),
	);
}

export function writeReviewWaiver(
	dir: string,
	child: string,
	w: { file: string; line?: number; reason: string },
	at: Date = new Date(),
): ReviewWaiver {
	const waiver: ReviewWaiver = {
		by: "person",
		file: w.file,
		...(w.line !== undefined ? { line: w.line } : {}),
		reason: w.reason.trim(),
		at: at.toISOString(),
	};
	writeFileSync(
		waiverFile(dir, child),
		`${JSON.stringify([...readReviewWaivers(dir, child), waiver], null, "\t")}\n`,
	);
	return waiver;
}

/** The verdict with the waived findings taken out: clean once every finding it listed is waived. */
export function applyWaivers(
	v: ReviewVerdict,
	waivers: ReviewWaiver[],
): ReviewVerdict {
	if (!waivers.length || !v.findings.length) return v;
	const kept = v.findings.filter(
		(f) => !waivers.some((w) => sameFinding(f, w)),
	);
	if (kept.length === v.findings.length) return v;
	return {
		...v,
		status: v.status === "findings" && !kept.length ? "clean" : v.status,
		findings: kept,
	};
}

const findingLine = (f: ReviewFinding) =>
	`- ${f.severity ? `[${f.severity}] ` : ""}${f.file ? `${f.file}${f.line ? `:${f.line}` : ""} ` : ""}${f.message}`;

/** About the R6 reason's cap: the reason is logged, printed, briefed and passed as one argument. */
const MAX_REASON = 2_000;

function findingLines(findings: ReviewFinding[]): string {
	const out: string[] = [];
	let size = 0;
	for (const f of findings) {
		const l = findingLine(f);
		if (size + l.length > MAX_REASON) break;
		out.push(l);
		size += l.length + 1;
	}
	const more = findings.length - out.length;
	return [...out, ...(more ? [`(+${more} more)`] : [])].join("\n");
}

/**
 * What a verdict does to the land: nothing when clean; findings fail it (or park it, as
 * the profile says) with the findings in the reason, which the next brief carries; an
 * error parks it, since a retried worker cannot fix the review command. `review` says
 * which, so the skill can land again once a person has fixed the command.
 */
export function reviewOutcome(
	v: ReviewVerdict,
	spec: Pick<ChildReviewSpec, "onFindings" | "timeoutMs">,
	head: string,
):
	| {
			status: "parked" | "failed";
			reason: string;
			review: "findings" | "error";
	  }
	| undefined {
	const at = head.slice(0, 7);
	const out = v.tail.slice(-MAX_REASON);
	if (v.status === "clean") return undefined;
	if (v.status === "error")
		return {
			status: "parked",
			review: "error",
			reason: `${v.timedOut ? `the child review timed out after ${spec.timeoutMs}ms` : `the child review could not run (exit ${v.exit})`} at ${at}\n${out}`,
		};
	const n = v.findings.length;
	return {
		status: spec.onFindings === "park" ? "parked" : "failed",
		review: "findings",
		reason: n
			? `${FINDINGS_REASON}${n} finding${n === 1 ? "" : "s"} at ${at}\n${findingLines(v.findings)}`
			: `${FINDINGS_REASON}findings at ${at}\n${out}`,
	};
}

/**
 * The child's ticket and plan block, and its acceptance specs as `<id> <path>` lines, from
 * the plan snapshot: what the plan says, never what the worker said about its work.
 */
function planInput(dir: string, child: string) {
	try {
		const plan = parsePlanSnapshot(
			readFileSync(join(dir, PLAN_FILE), "utf8"),
		)?.plan;
		const mine = plan?.children.find((c) => c.key === child);
		if (!plan || !mine) return { block: undefined, specs: "" };
		const specs = mine.requirements.flatMap((id) =>
			plan.children
				.filter((c) => c.acceptance[id])
				.map((c) => `${id} ${c.acceptance[id]}`),
		);
		return {
			block: JSON.stringify(
				{ ticket: { key: mine.key, summary: mine.summary }, plan: mine },
				null,
				"\t",
			),
			specs: [...new Set(specs)].join("\n"),
		};
	} catch {
		return { block: undefined, specs: "" };
	}
}

const dispatchedAttempt = (dir: string, child: string) =>
	readRows(dir)
		.rows.filter((x) => x.child === child && x.stage === "dispatched")
		.at(-1)?.attempt ?? 0;

/**
 * Records a pass the land reused for `head`: the same diff (patch id) already passed at an
 * earlier head in this land. Every head a land merges then has a review row of its own, so
 * the run log explains each merge.
 */
export function recordReusedReview(
	dir: string,
	child: string,
	base: string,
	head: string,
): void {
	appendRow(dir, {
		child,
		attempt: dispatchedAttempt(dir, child),
		stage: "review",
		status: "clean",
		data: { base, head, exit: 0, findings: [], reused: true },
	});
}

/**
 * The child review that blocked `head`, when the last review recorded for that head did:
 * its findings or its own error. A merge at that head went past the review, so it is never
 * recorded as a landing without a person.
 */
export function failedReviewAt(
	rows: RunRow[],
	child: string,
	head: string | undefined,
): RunRow | undefined {
	if (!head) return undefined;
	const last = rows
		.filter(
			(r) => r.child === child && r.stage === "review" && r.data?.head === head,
		)
		.at(-1);
	return last && last.status !== "clean" ? last : undefined;
}

/** The review rows of `child` that hold a verdict: an error decided nothing, so it is never reused. */
const verdictRows = (dir: string, child: string) =>
	readRows(dir).rows.filter(
		(r) =>
			r.child === child &&
			r.stage === "review" &&
			typeof r.data?.head === "string" &&
			(r.status === "clean" || r.status === "findings"),
	);

/** The verdict a row recorded, before any waiver: `verdict` holds it once waivers changed the row's status. */
function recordedVerdict(r: RunRow): ReviewVerdict | undefined {
	const findings = Array.isArray(r.data?.findings)
		? (r.data.findings as unknown[])
				.map(finding)
				.filter((f): f is ReviewFinding => f !== undefined)
		: [];
	const status = (r.data?.verdict ?? r.status) as ReviewStatus;
	// Findings the reviewer printed no list of have no key to waive or match: review again.
	if (status === "findings" && !findings.length) return undefined;
	return {
		status,
		exit:
			typeof r.data?.exit === "number"
				? r.data.exit
				: status === "clean"
					? 0
					: 1,
		findings,
		tail: "",
	};
}

/**
 * Runs the profile's child review in the child's worktree against `base..head`, the
 * head that passed the exit gate, and records the verdict in the run log. A head already
 * reviewed reuses its verdict; a head that descends from the last reviewed one is judged
 * on the commits since it (`PORTIA_DIFF`, `PORTIA_SINCE_SHA`), with the whole `base..head`
 * diff as context (`PORTIA_FULL_DIFF`). The person's waivers apply to either.
 */
export async function reviewChild(ctx: {
	exec: Exec;
	profile: Profile;
	spec: ChildReviewSpec;
	dir: string;
	env: WorkerEnv;
	child: string;
	parent: string;
	base: string;
	head: string;
}): Promise<ReviewVerdict> {
	const { exec, env } = ctx;
	const waivers = readReviewWaivers(ctx.dir, ctx.child);
	const rows = verdictRows(ctx.dir, ctx.child);
	const record = (raw: ReviewVerdict, extra: Record<string, unknown>) => {
		const v = applyWaivers(raw, waivers);
		appendRow(ctx.dir, {
			child: ctx.child,
			attempt: dispatchedAttempt(ctx.dir, ctx.child),
			stage: "review",
			status: v.status,
			data: {
				base: ctx.base,
				head: ctx.head,
				exit: raw.exit,
				...(raw.timedOut ? { timedOut: true } : {}),
				findings: raw.findings,
				...(v.status !== raw.status ? { verdict: raw.status } : {}),
				...(v.findings.length < raw.findings.length
					? { waived: raw.findings.length - v.findings.length }
					: {}),
				...extra,
			},
		});
		return v;
	};
	const atHead = rows.filter((r) => r.data?.head === ctx.head).at(-1);
	const earlier = atHead && recordedVerdict(atHead);
	if (earlier) return record(earlier, { reused: true });
	const last = rows.at(-1)?.data?.head as string | undefined;
	const since =
		last &&
		(
			await exec("git", ["merge-base", "--is-ancestor", last, ctx.head], {
				cwd: env.worktree,
			})
		).code === 0
			? last
			: undefined;
	const diffOf = (from: string) =>
		must(exec, "git", ["diff", `${from}..${ctx.head}`], { cwd: env.worktree });
	const diff = join(ctx.dir, `review-${ctx.child}.diff`);
	writeFileSync(diff, await diffOf(since ?? ctx.base));
	const fullDiff = join(ctx.dir, `review-${ctx.child}.full.diff`);
	if (since) writeFileSync(fullDiff, await diffOf(ctx.base));
	const input = planInput(ctx.dir, ctx.child);
	const planFile = join(ctx.dir, `review-${ctx.child}.plan.json`);
	if (input.block) writeFileSync(planFile, input.block);
	const ripples = readRows(ctx.dir)
		.rows.filter((x) => x.child === ctx.child && x.stage === "result")
		.at(-1)?.ripples;
	const r = await exec("sh", ["-c", ctx.spec.cmd], {
		cwd: env.worktree,
		env: {
			...gateVars(ctx.profile, env.envFile),
			PORTIA_BASE_SHA: ctx.base,
			PORTIA_HEAD_SHA: ctx.head,
			PORTIA_DIFF: diff,
			PORTIA_FULL_DIFF: since ? fullDiff : "",
			PORTIA_SINCE_SHA: since ?? "",
			PORTIA_CHILD: ctx.child,
			PORTIA_PARENT: ctx.parent,
			PORTIA_WORKTREE: env.worktree,
			PORTIA_PLAN: input.block ? planFile : "",
			PORTIA_SPECS: input.specs,
			PORTIA_RIPPLES: (ripples ?? [])
				.map((x) => `${x.kind} ${x.file}`)
				.join("\n"),
		},
		timeoutMs: ctx.spec.timeoutMs,
		// Room for a whole-output findings object; the last line is kept either way.
		keepTail: 1024 * 1024,
	});
	return record(verdictOf(r), since ? { since } : {});
}
