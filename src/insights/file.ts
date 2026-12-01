import type { RippleGlobs } from "../core/ripple";
import type { Run } from "../core/runs";
import { minutesSince } from "../core/signoff";
import type { Tracker } from "../plan/tracker";
import { type Classified, DEFAULT_RIPPLE_GLOBS } from "./classify";
import { type Insights, insights } from "./report";

/** What `insights.fileAbove` sets: a cause costing more than either figure is filed. */
export interface FileAbove {
	tokens?: number;
	minutes?: number;
}

/** One cause of one run, ready to file as an issue or to add to the issue already open for it. */
export interface Filing {
	/** Cause and failing step, as the marker line and the label carry them. */
	cause: string;
	label: string;
	summary: string;
	description: string;
	/** What an open issue for the same cause is given instead. */
	comment: string;
}

const n = (v: number) => v.toLocaleString("en-GB");
const MARKER = "insights-cause:";
const LABEL_MAX = 50;

const causeName = (c: { kind: string; step?: string }) =>
	c.step ? `${c.kind}:${c.step}` : c.kind;

/** One cause in a run, with what its failed attempts spent: the cost of the failures, not of the retries. */
interface Spent {
	cause: string;
	kind: string;
	attempts: Classified[];
	tokens: number;
	minutes: number;
}

/** What the attempt a failure came from spent: its tokens and its minutes from dispatch to result. */
function spentOn(run: Run, child: string, attempt: number) {
	const rows = run.rows.filter(
		(r) => r.child === child && r.attempt === attempt,
	);
	const from = rows.find((r) => r.stage === "dispatched")?.at;
	const result = rows.find((r) => r.stage === "result");
	return {
		tokens: result?.tokens ?? 0,
		minutes: from && result ? minutesSince(from, result.at) : 0,
	};
}

function spentByCause(run: Run, wasted: Classified[]): Spent[] {
	const by = new Map<string, Spent>();
	const counted = new Set<string>();
	for (const w of wasted) {
		const step = "step" in w.cause ? w.cause.step : undefined;
		const cause = causeName({ kind: w.cause.kind, step });
		const t = by.get(cause) ?? {
			cause,
			kind: w.cause.kind,
			attempts: [],
			tokens: 0,
			minutes: 0,
		};
		t.attempts.push(w);
		const id = `${cause}\u0000${w.child}\u0000${w.source}`;
		if (!counted.has(id)) {
			counted.add(id);
			const s = spentOn(run, w.child, w.source);
			t.tokens += s.tokens;
			t.minutes = Math.round((t.minutes + s.minutes) * 10) / 10;
		}
		by.set(cause, t);
	}
	return [...by.values()];
}

const firstLines = (text: string, count: number) =>
	text
		.split("\n")
		.filter((l) => l.trim())
		.slice(0, count)
		.join("\n");

/** The failing text behind one attempt's cause, read from the run log rows it was classified from. */
function failureText(run: Run, rows: number[], lines: number): string {
	const out: string[] = [];
	for (const i of rows) {
		const r = run.rows[i];
		if (!r) continue;
		const steps = Array.isArray(r.data?.steps)
			? (r.data.steps as { ok?: unknown; tail?: unknown }[])
			: [];
		const failed = steps.find((s) => s?.ok === false);
		if (typeof failed?.tail === "string") out.push(failed.tail);
		else if (typeof r.data?.message === "string") out.push(r.data.message);
		else if (typeof r.data?.reason === "string") out.push(r.data.reason);
		else if (r.data) out.push(JSON.stringify(r.data));
	}
	return firstLines(out.join("\n"), lines);
}

function evidence(run: Run, c: Spent): string {
	const unknown = c.kind === "unknown";
	return c.attempts
		.map((a) => {
			const text = failureText(run, a.rows, unknown ? 30 : 5);
			return [
				`- ${a.child}, attempt ${a.source} failed, attempt ${a.attempt} redone`,
				...(text
					? [
							unknown ? "  Raw failure text:" : "  Failing output:",
							...text.split("\n").map((l) => `    ${l}`),
						]
					: []),
			].join("\n");
		})
		.join("\n");
}

function figures(report: Insights): string {
	const t = report.totals;
	return [
		`Children ${t.children}, landed ${t.landed}, first pass ${t.firstPass} (${t.firstPassRate}%)`,
		`Tokens ${n(t.tokens)}, of which rework ${n(t.rework.tokens)} (${t.reworkShare.tokens}%)`,
		`Minutes ${t.workMinutes}, of which rework ${t.rework.minutes} (${t.reworkShare.minutes}%)`,
	].join("\n");
}

const over = (c: Spent, above: FileAbove) =>
	(above.tokens !== undefined && c.tokens > above.tokens) ||
	(above.minutes !== undefined && c.minutes > above.minutes);

/** A run is finished when its epic gate passed, or every child of its plan landed or was closed. */
export function isFinished(run: Run): boolean {
	if (run.rows.some((r) => r.stage === "epic" && r.status === "pass"))
		return true;
	const closed = new Set(run.plan.closed ?? []);
	const landed = new Set(
		run.rows.filter((r) => r.stage === "landed").map((r) => r.child),
	);
	return (
		run.plan.children.length > 0 &&
		run.plan.children.every((c) => landed.has(c.key) || closed.has(c.key))
	);
}

/**
 * The run's causes that cost more than `above`, each as a filing. Infra is not the child's
 * fault, so it is never filed. A cause classified unknown carries its raw failure text.
 */
export function planFilings(
	runs: Run[],
	above: FileAbove,
	globs: RippleGlobs = DEFAULT_RIPPLE_GLOBS,
): Filing[] {
	const out: Filing[] = [];
	for (const run of runs) {
		const report = insights([run], true, globs);
		for (const c of spentByCause(run, report.detail?.attempts ?? [])) {
			if (c.kind === "infra" || !over(c, above)) continue;
			const { cause } = c;
			const body = [
				`Run ${run.key}: ${c.attempts.length} attempt(s) lost to ${cause}, ${n(c.tokens)} tokens, ${c.minutes} min.`,
				"",
				evidence(run, c),
				"",
				figures(report),
			].join("\n");
			out.push({
				cause,
				label: `insights:${cause}`.slice(0, LABEL_MAX),
				summary: `Rework: ${cause}`,
				description: `${MARKER} ${cause}\n\n${body}`,
				comment: body,
			});
		}
	}
	return out;
}

/** What filing did with one filing: an issue filed, or the open one commented on. */
export interface Filed {
	cause: string;
	action: "filed" | "commented";
	key: string;
}

/** Files each filing, or comments on the open issue already carrying its cause's label. */
export async function fileFilings(
	tracker: Tracker,
	filings: Filing[],
): Promise<Filed[]> {
	if (!tracker.createIssue || !tracker.searchIssues)
		throw new Error("this tracker cannot file issues");
	const out: Filed[] = [];
	for (const f of filings) {
		const carries = (i: { description: string }) =>
			i.description
				.split("\n")
				.some((l) => l.trim() === `${MARKER} ${f.cause}`);
		// A tracker can drop a label it does not know, so the marker line decides, not the label.
		const found =
			(await tracker.searchIssues({ labels: [f.label], open: true })).find(
				carries,
			) ?? (await tracker.searchIssues({ open: true })).find(carries);
		if (found) {
			await tracker.comment(found.key, f.comment);
			out.push({ cause: f.cause, action: "commented", key: found.key });
			continue;
		}
		const key = await tracker.createIssue({
			summary: f.summary,
			description: f.description,
			labels: [f.label],
		});
		out.push({ cause: f.cause, action: "filed", key });
	}
	return out;
}
