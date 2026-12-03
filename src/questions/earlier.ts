import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { RUN_REPO_FILE, repoOfMark } from "../core/run-repo";
import { portiaHome } from "../core/rundir";
import { readRows } from "../core/runlog";
import type { RunRow } from "../core/types";
import { readQuestions } from "./questions";

/** One question a worker asked, with its suggested answers and the one it recommends. */
export interface Asked {
	question: string;
	options?: string[];
	recommended?: number;
	/**
	 * The worker's word that taking `recommended` spends no money, widens no permission and
	 * can be undone. Without it the question never takes a default: it waits on the person.
	 */
	safeDefault?: true;
}

/** An answer a person gave, and where: the run, and the child that asked when one did. */
export interface KnownAnswer {
	question: string;
	answer: string;
	run: string;
	child?: string;
	at?: string;
	/** Whether a parked question's answer or one given before the run started. */
	from?: "park" | "before";
}

/** An earlier answer taken for a question: the question asked now, and the answer's source. */
export interface RuleAnswer {
	question: string;
	answer: string;
	source: KnownAnswer;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

/** A question as compared: case, spacing and closing punctuation do not make it another. */
export const sameQuestion = (q: string) =>
	q
		.toLowerCase()
		.replace(/\s+/g, " ")
		.replace(/[\s?.!:;,]+$/, "")
		.trim();

/**
 * The answers a person recorded in the run in `dir`: to its children's parked questions,
 * and to the questions asked before the run started. Scripted and default answers are no
 * one's word, and an answer taken by rule is only a copy of one, so neither counts.
 */
export function answersIn(dir: string, rows?: RunRow[]): KnownAnswer[] {
	const run = basename(dir);
	const all = rows ?? readRows(dir).rows;
	const parked = all.flatMap((r) => {
		if (
			r.stage !== "decision" ||
			r.data?.kind !== "parked" ||
			r.data?.by !== "person"
		)
			return [];
		const question = str(r.data.question) || str(r.data.why);
		const answer = str(r.data.answer).trim();
		return question && answer
			? [
					{
						question,
						answer,
						run,
						child: r.child,
						at: r.at,
						from: "park" as const,
					},
				]
			: [];
	});
	const scripted = scriptedBeforeRun(all);
	const asked = (readQuestions(dir) ?? []).flatMap((q) =>
		q.answer && !scripted.has(scriptKey(q.child ?? "", q.question, q.answer))
			? [
					{
						question: q.question,
						answer: q.answer,
						run,
						from: "before" as const,
						...(q.child ? { child: q.child } : {}),
					},
				]
			: [],
	);
	// Read back to front, a later answer to a parked question comes before a pre-run one.
	return [...asked, ...parked];
}

const scriptKey = (child: string, question: string, answer: string) =>
	`${child}\u0000${sameQuestion(question)}\u0000${answer.trim()}`;

/**
 * The pre-run answers a script gave rather than a person: `portia eval-answer questions`
 * writes the same answer to questions.json and logs it as a decision by "eval". The epic's
 * own questions are logged under the epic's key, so the key is matched without the child too.
 */
function scriptedBeforeRun(rows: RunRow[]): Set<string> {
	const out = new Set<string>();
	for (const r of rows)
		if (
			r.stage === "decision" &&
			r.data?.kind === "question" &&
			r.data?.by !== "person"
		) {
			const q = str(r.data.why);
			const a = str(r.data.answer);
			out.add(scriptKey(r.child, q, a));
			out.add(scriptKey("", q, a));
		}
	return out;
}

function repoOfRun(dir: string): string | undefined {
	try {
		return repoOfMark(
			JSON.parse(readFileSync(join(dir, RUN_REPO_FILE), "utf8")),
		);
	} catch {
		return undefined;
	}
}

/**
 * Every answer a person gave that a question in the run in `dir` may take: the run's own
 * first, then those of every other run of the same repository, latest first. Runs whose
 * repository is unknown are never read, so one repository's answers never reach another's.
 */
export function knownAnswers(
	dir: string,
	o: {
		rows?: RunRow[];
		home?: string;
		/**
		 * A child whose own answers to its parks in this run are left out: they did not settle
		 * it. Its answers given before the run started still count.
		 */
		except?: string;
	} = {},
): KnownAnswer[] {
	const own = answersIn(dir, o.rows).filter(
		(a) => !o.except || a.child !== o.except || a.from !== "park",
	);
	const repo = repoOfRun(dir);
	const runs = join(o.home ?? portiaHome(), "runs");
	if (!repo || !existsSync(runs)) return own.reverse();
	// Archived runs sit under runs/.archive, which is no run itself.
	const archive = join(runs, ".archive");
	const others = [runs, archive]
		.flatMap((root) =>
			readable(() => readdirSync(root).map((name) => join(root, name))),
		)
		.filter((d) => basename(d) !== basename(dir) && repoOfRun(d) === repo)
		.flatMap((d) => readable(() => answersIn(d)))
		.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
	return [...own.reverse(), ...others];
}

/** What `read` returns, or nothing when it throws: one unreadable run never costs the rest. */
function readable<T>(read: () => T[]): T[] {
	try {
		return read();
	} catch {
		return [];
	}
}

/** The questions a child already had answered by rule in this run: a rule answers each once. */
function ruledBefore(rows: RunRow[], child: string): Set<string> {
	const out = new Set<string>();
	for (const r of rows)
		if (
			r.child === child &&
			r.stage === "decision" &&
			r.data?.kind === "parked" &&
			r.data?.by === "rule"
		)
			for (const s of (r.data.sources as { asked?: unknown }[] | undefined) ??
				[])
				out.add(sameQuestion(str(s?.asked)));
	return out;
}

/**
 * Whether an earlier answer still fits the question asked now: with options, only when it
 * is one of them, since the choices have moved on from it otherwise; without, always.
 */
function stillFits(a: Asked, answer: string): boolean {
	const options = (a.options ?? []).filter((o) => typeof o === "string");
	return (
		!options.length ||
		options.some((o) => sameQuestion(o) === sameQuestion(answer))
	);
}

/**
 * The earlier answer to each of `asked`, when every one has one; undefined when any has
 * none, its earlier answer is none of the options offered now, the question or that answer
 * reads as barred from a default (below), or was answered by rule
 * for this child already (the answer did not settle it, so the person decides this time). Within the run `o.run`, an answer counts only when this
 * child asked it or no child did: a sibling's answer settled the sibling's own part.
 */
export function answerByRule(
	asked: Asked[],
	known: KnownAnswer[],
	o: { rows?: RunRow[]; child?: string; run?: string } = {},
): RuleAnswer[] | undefined {
	if (!asked.length) return undefined;
	const ruled = o.child ? ruledBefore(o.rows ?? [], o.child) : new Set();
	const covers = (k: KnownAnswer) =>
		k.run !== o.run || !k.child || k.child === o.child;
	const out: RuleAnswer[] = [];
	for (const a of asked) {
		const q = sameQuestion(a.question);
		if (!q || ruled.has(q)) return undefined;
		const source = known.find(
			(k) => covers(k) && sameQuestion(k.question) === q,
		);
		if (!source || !stillFits(a, source.answer)) return undefined;
		// An earlier yes covered that occasion only: the person approves each of these afresh.
		if (NEVER_DEFAULT.test(a.question) || NEVER_DEFAULT.test(source.answer))
			return undefined;
		out.push({ question: a.question, answer: source.answer, source });
	}
	return out;
}

/** Several answers as one note, each after its question; one answer is its own text. */
export function answerText(answers: { question: string; answer: string }[]) {
	return answers.length === 1
		? (answers[0]?.answer ?? "")
		: answers.map((a) => `- ${a.question} Answer: ${a.answer}`).join("\n");
}

/** How a rule answer quotes its sources, for the decision row. */
export const quoted = (answers: RuleAnswer[]) =>
	answers.map((a) => ({
		asked: a.question,
		run: a.source.run,
		...(a.source.child ? { child: a.source.child } : {}),
		question: a.source.question,
		answer: a.source.answer,
		...(a.source.at ? { at: a.source.at } : {}),
	}));

/**
 * Questions neither a default nor an earlier answer may settle, whatever the worker says of them: anything
 * that reads as spending money, widening a permission or the paths a child may change, or
 * doing what cannot be undone waits on the person whatever the profile says.
 */
const NEVER_DEFAULT =
	/\b(spend\w*|spent|costs?|pay\w*|paid|purchas\w*|buy\w*|bought|billing|bill|budget|price\w*|charge\w*|invoice\w*|subscri\w*|licen[cs]e\w*|permissions?|permit\w*|grant\w*|privileg\w*|sudo|root|admin\w*|access|credentials?|secrets?|tokens?|api[- ]?keys?|allowlist\w*|touches|outside|scope|sensitive|delete\w*|deleting|remov\w*|drop\w*|destroy\w*|wipe\w*|purg\w*|truncat\w*|overwrit\w*|irreversibl\w*|undo\w*|undone|revert\w*|rewrit\w*|force[- ]?push\w*|reset|rebase|merg\w*|migrat\w*|production|prod|deploy\w*|releas\w*|publish\w*|send\w*|email\w*|notif\w*|external|data)\b/i;

/**
 * The worker's recommended answer to each of `asked`, when every one has one, the worker
 * marked every one safe to take by default, and none reads as barred from a default;
 * undefined otherwise, so the person decides.
 */
export function recommendedAnswers(
	asked: Asked[],
): { question: string; answer: string }[] | undefined {
	if (!asked.length) return undefined;
	const out: { question: string; answer: string }[] = [];
	for (const a of asked) {
		const pick =
			a.recommended === undefined ? undefined : a.options?.[a.recommended];
		if (
			!pick ||
			a.safeDefault !== true ||
			NEVER_DEFAULT.test(a.question) ||
			NEVER_DEFAULT.test(pick)
		)
			return undefined;
		out.push({ question: a.question, answer: pick });
	}
	return out;
}

/** The questions a parked result row recorded as the worker's own; none for any other park. */
export function askedIn(row: RunRow | undefined): Asked[] {
	const qs = row?.data?.questions;
	return Array.isArray(qs)
		? qs.flatMap((q: Asked) =>
				q && typeof q.question === "string" && q.question.trim() ? [q] : [],
			)
		: [];
}
