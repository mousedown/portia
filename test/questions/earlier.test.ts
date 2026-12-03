import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { testProfile } from "../../src/core/config";
import { RUN_REPO_FILE } from "../../src/core/run-repo";
import { appendRow, readRows } from "../../src/core/runlog";
import type { Run } from "../../src/core/runs";
import {
	answerRounds,
	insights,
	renderInsights,
	runAnswerRounds,
} from "../../src/insights/report";
import {
	answerByRule,
	answerText,
	knownAnswers,
	recommendedAnswers,
	sameQuestion,
} from "../../src/questions/earlier";
import { recordQuestions } from "../../src/questions/questions";
import { applyOutcome } from "../../src/result/apply";
import { askedText, parseResult } from "../../src/result/parse";
import { fakeExec } from "../helpers/fake-exec";

const home = () => mkdtempSync(join(tmpdir(), "portia-earlier-"));

/** A run directory under `h` owned by `repo` (none when undefined). */
function run(h: string, key: string, repo?: string) {
	const dir = join(h, "runs", key);
	mkdirSync(dir, { recursive: true });
	if (repo) writeFileSync(join(dir, RUN_REPO_FILE), JSON.stringify({ repo }));
	return dir;
}

const answered = (
	dir: string,
	child: string,
	question: string,
	answer: string,
	by = "person",
	at = "2026-10-01T09:00:00.000Z",
) =>
	appendRow(dir, {
		at,
		child,
		attempt: 1,
		stage: "decision",
		status: "answer",
		data: { kind: "parked", by, answer, why: question },
	});

describe("knownAnswers", () => {
	it("reads a person's answers from this run and other runs of the same repository only", () => {
		const h = home();
		const now = run(h, "GH-1", "app");
		const same = run(h, "GH-90", "app");
		const other = run(h, "GH-80", "elsewhere");
		const unknown = run(h, "GH-70");
		answered(same, "GH-91", "Which greeting?", "Say hello.");
		answered(other, "GH-81", "Which colour?", "Red.");
		answered(unknown, "GH-71", "Which size?", "Small.");
		answered(same, "GH-92", "Which font?", "Serif.", "eval");
		answered(same, "GH-93", "Which port?", "3000.", "default");
		recordQuestions(now, [
			{ id: "GH-1/open-1", kind: "open", question: "Ship on Friday?" },
		]);
		writeFileSync(
			join(now, "questions.json"),
			JSON.stringify([
				{
					id: "GH-1/open-1",
					kind: "open",
					question: "Ship on Friday?",
					answer: "No.",
				},
			]),
		);
		const known = knownAnswers(now, { home: h });
		expect(known.map((k) => [k.run, k.question, k.answer])).toEqual([
			["GH-1", "Ship on Friday?", "No."],
			["GH-90", "Which greeting?", "Say hello."],
		]);
	});

	it("leaves out pre-run answers a script gave, keeping the person's", () => {
		const h = home();
		const now = run(h, "GH-1", "app");
		const earlier = run(h, "GH-90", "app");
		writeFileSync(
			join(earlier, "questions.json"),
			JSON.stringify([
				{
					id: "GH-90/open-1",
					kind: "open",
					question: "Ship on Friday?",
					answer: "Yes.",
				},
				{
					id: "GH-91/open-1",
					child: "GH-91",
					kind: "open",
					question: "Which font?",
					answer: "Serif.",
				},
			]),
		);
		appendRow(earlier, {
			child: "GH-90",
			attempt: 0,
			stage: "decision",
			status: "answer",
			data: {
				kind: "question",
				by: "eval",
				answer: "Yes.",
				why: "Ship on Friday?",
			},
		});
		expect(knownAnswers(now, { home: h }).map((k) => k.question)).toEqual([
			"Which font?",
		]);
	});

	it("leaves out a child's own answers in this run: they did not settle its question", () => {
		const h = home();
		const now = run(h, "GH-1", "app");
		answered(now, "GH-3", "Which greeting?", "Hi.");
		answered(now, "GH-4", "Which greeting?", "Hello.");
		expect(
			knownAnswers(now, { home: h, except: "GH-3" }).map((k) => k.child),
		).toEqual(["GH-4"]);
	});

	it("keeps a child's own answers given before the run, leaving out only its parked ones", () => {
		const h = home();
		const now = run(h, "GH-1", "app");
		writeFileSync(
			join(now, "questions.json"),
			JSON.stringify([
				{
					id: "GH-3/open-1",
					child: "GH-3",
					kind: "open",
					question: "Which font?",
					answer: "Serif.",
				},
			]),
		);
		answered(now, "GH-3", "Which greeting?", "Hi.");
		expect(
			knownAnswers(now, { home: h, except: "GH-3" }).map((k) => [
				k.child,
				k.answer,
				k.from,
			]),
		).toEqual([["GH-3", "Serif.", "before"]]);
	});

	it("reads archived runs of the same repository too", () => {
		const h = home();
		const now = run(h, "GH-1", "app");
		answered(
			run(h, ".archive/GH-90", "app"),
			"GH-91",
			"Which greeting?",
			"Hi.",
		);
		answered(
			run(h, ".archive/GH-80", "elsewhere"),
			"GH-81",
			"Which colour?",
			"Red.",
		);
		expect(
			knownAnswers(now, { home: h }).map((k) => [k.run, k.answer]),
		).toEqual([["GH-90", "Hi."]]);
	});

	it("puts the latest answer to a question first", () => {
		const h = home();
		const now = run(h, "GH-1", "app");
		answered(run(h, "GH-90", "app"), "GH-91", "Which greeting?", "Hi.");
		answered(
			run(h, "GH-95", "app"),
			"GH-96",
			"Which greeting?",
			"Hello.",
			"person",
			"2026-11-01T09:00:00.000Z",
		);
		expect(knownAnswers(now, { home: h })[0]).toMatchObject({
			run: "GH-95",
			answer: "Hello.",
		});
	});
});

describe("knownAnswers, reading history", () => {
	it("keeps this run's answers when another run of the repository cannot be read", () => {
		const h = home();
		const now = run(h, "GH-1", "app");
		answered(now, "GH-4", "Which greeting?", "Hello.");
		const bad = run(h, "GH-90", "app");
		mkdirSync(join(bad, "questions.json"));
		expect(knownAnswers(now, { home: h }).map((k) => k.answer)).toEqual([
			"Hello.",
		]);
	});

	it("puts a later answer to a parked question before an answer given before the run", () => {
		const h = home();
		const now = run(h, "GH-1", "app");
		writeFileSync(
			join(now, "questions.json"),
			JSON.stringify([
				{
					id: "GH-1/open-1",
					kind: "open",
					question: "Which greeting?",
					answer: "Hi.",
				},
			]),
		);
		answered(now, "GH-4", "Which greeting?", "Hey.");
		answered(
			now,
			"GH-4",
			"Which greeting?",
			"Hello.",
			"person",
			"2026-10-02T09:00:00.000Z",
		);
		expect(knownAnswers(now, { home: h }).map((k) => k.answer)).toEqual([
			"Hello.",
			"Hey.",
			"Hi.",
		]);
	});
});

describe("answerByRule", () => {
	const known = [
		{
			question: "Which greeting should it use?",
			answer: "Hello.",
			run: "GH-9",
		},
		{ question: "Should it shout?", answer: "No.", run: "GH-9" },
	];

	it("answers when every question has an earlier answer, case and closing punctuation aside", () => {
		const r = answerByRule(
			[
				{ question: "which greeting should it use" },
				{ question: "Should it shout?" },
			],
			known,
		);
		expect(r?.map((a) => [a.answer, a.source.run])).toEqual([
			["Hello.", "GH-9"],
			["No.", "GH-9"],
		]);
		expect(answerText(r ?? [])).toBe(
			"- which greeting should it use Answer: Hello.\n- Should it shout? Answer: No.",
		);
	});

	it("answers nothing when any question is new", () => {
		expect(
			answerByRule(
				[{ question: "Should it shout?" }, { question: "Which font?" }],
				known,
			),
		).toBeUndefined();
	});

	it("takes an earlier answer for a question with options only when it is one of them", () => {
		const shout = (options: string[]) => [
			{ question: "Should it shout?", options, recommended: 0 },
		];
		expect(answerByRule(shout(["yes", "no"]), known)?.[0]?.answer).toBe("No.");
		expect(answerByRule(shout(["Whisper", "Sing"]), known)).toBeUndefined();
		// Without options the earlier answer is taken as it stands.
		expect(
			answerByRule([{ question: "Should it shout?" }], known),
		).toHaveLength(1);
	});

	it("asks the person again when the question, or its earlier answer, widens scope, spends or cannot be undone", () => {
		const widening = [
			{
				question: "May it change files outside its touches?",
				answer: "Yes, this once.",
				run: "GH-9",
			},
			{
				question: "Where should the report go?",
				answer: "Publish it to production.",
				run: "GH-9",
			},
		];
		expect(
			answerByRule(
				[{ question: "May it change files outside its touches?" }],
				widening,
			),
		).toBeUndefined();
		expect(
			answerByRule([{ question: "Where should the report go?" }], widening),
		).toBeUndefined();
		// A plain yes to buying something is still a spending decision.
		expect(
			answerByRule(
				[{ question: "Should I buy another runner?" }],
				[
					{
						question: "Should I buy another runner?",
						answer: "Yes",
						run: "GH-9",
					},
				],
			),
		).toBeUndefined();
		// One such question holds the whole batch for the person.
		expect(
			answerByRule(
				[
					{ question: "Should it shout?" },
					{ question: "May it change files outside its touches?" },
				],
				[...known, ...widening],
			),
		).toBeUndefined();
	});

	it("answers a child's question by rule once: asked again, it goes to the person", () => {
		const dir = run(home(), "GH-1");
		appendRow(dir, {
			child: "GH-3",
			attempt: 1,
			stage: "decision",
			status: "answer",
			data: {
				kind: "parked",
				by: "rule",
				answer: "No.",
				sources: [{ asked: "Should it shout?", run: "GH-9" }],
			},
		});
		const rows = readRows(dir).rows;
		const asked = [{ question: "should it shout" }];
		expect(answerByRule(asked, known, { rows, child: "GH-3" })).toBeUndefined();
		expect(answerByRule(asked, known, { rows, child: "GH-4" })).toHaveLength(1);
	});

	it("takes from this run only the child's own or the epic's answer, never a sibling's", () => {
		const inRun = [
			{
				question: "Should I proceed?",
				answer: "Yes.",
				run: "GH-1",
				child: "GH-4",
			},
		];
		const asked = [{ question: "Should I proceed?" }];
		const o = { child: "GH-3", run: "GH-1" };
		expect(answerByRule(asked, inRun, o)).toBeUndefined();
		const epic = [
			{ question: "Should I proceed?", answer: "No.", run: "GH-1" },
		];
		expect(answerByRule(asked, epic, o)?.[0]?.answer).toBe("No.");
		expect(
			answerByRule(
				asked,
				[{ ...inRun[0], child: "GH-3" }] as typeof inRun,
				o,
			)?.[0]?.answer,
		).toBe("Yes.");
	});

	it("takes an earlier run's answer whichever child asked it there", () => {
		const earlier = [
			{
				question: "Which greeting?",
				answer: "Hello.",
				run: "GH-90",
				child: "GH-91",
			},
		];
		expect(
			answerByRule([{ question: "Which greeting?" }], earlier, {
				child: "GH-3",
				run: "GH-1",
			})?.[0]?.source.run,
		).toBe("GH-90");
	});

	it("treats spacing and case as the same question", () => {
		expect(sameQuestion("  Which   Greeting? ")).toBe("which greeting");
	});
});

describe("recommendedAnswers", () => {
	it("takes each question's recommended option", () => {
		expect(
			recommendedAnswers([
				{
					question: "Which greeting?",
					options: ["Hi", "Hello"],
					recommended: 1,
					safeDefault: true,
				},
			]),
		).toEqual([{ question: "Which greeting?", answer: "Hello" }]);
	});

	it("takes none the worker did not mark safe to take by default", () => {
		expect(
			recommendedAnswers([
				{
					question: "Which greeting?",
					options: ["Hi", "Hello"],
					recommended: 1,
				},
			]),
		).toBeUndefined();
	});

	it("takes none when a question has no recommendation", () => {
		expect(
			recommendedAnswers([
				{
					question: "Which greeting?",
					options: ["Hi", "Hello"],
					recommended: 0,
				},
				{ question: "Shout?" },
			]),
		).toBeUndefined();
	});

	it("never defaults what spends money, widens a permission or cannot be undone", () => {
		for (const question of [
			"Should I raise the budget for the API?",
			"May I grant the bot write permissions?",
			"Delete the old table?",
			"Run the migration on production?",
			"Should I remove the legacy users table?",
			"May I edit src/core/config.ts outside my touches?",
			"Overwrite the generated fixtures?",
		])
			expect(
				recommendedAnswers([
					{
						question,
						options: ["Yes", "No"],
						recommended: 0,
						safeDefault: true,
					},
				]),
			).toBeUndefined();
		expect(
			recommendedAnswers([
				{
					question: "How should old rows be handled?",
					options: ["Keep them", "Delete them"],
					recommended: 1,
					safeDefault: true,
				},
			]),
		).toBeUndefined();
	});
});

describe("a result asking several questions", () => {
	const base = {
		child: "GH-3",
		status: "parked",
		head: "abc1234",
		gates: { task: "pass", exit: "pass" },
		evidence: {},
	};

	it("is one park whose text numbers every question with its recommendation", () => {
		const out = parseResult(
			JSON.stringify({
				...base,
				questions: [
					{
						question: "Which greeting?",
						options: ["Hi", "Hello"],
						recommended: 1,
					},
					{ question: "Shout?" },
				],
			}),
			"GH-3",
		);
		if (!out.ok) throw new Error(out.error);
		expect(out.result.question).toBe(
			"1. Which greeting? Options: Hi / Hello (recommended: Hello).\n2. Shout?",
		);
		expect(out.result.questions).toEqual([
			{ question: "Which greeting?", options: ["Hi", "Hello"], recommended: 1 },
			{ question: "Shout?" },
		]);
		expect(out.result.options).toBeUndefined();
	});

	it("refuses a park whose questions hold a blank one, alone or in a batch", () => {
		for (const questions of [
			[{ question: "   " }],
			[{ question: "Shout?" }, { question: "\n\t" }],
		])
			expect(
				parseResult(JSON.stringify({ ...base, questions }), "GH-3").ok,
			).toBe(false);
		expect(
			parseResult(JSON.stringify({ ...base, question: "  " }), "GH-3").ok,
		).toBe(false);
	});

	it("reads one question in `questions` as the plain `question` it always was", () => {
		const out = parseResult(
			JSON.stringify({
				...base,
				questions: [
					{ question: "Shout?", options: ["Yes", "No"], recommended: 1 },
				],
			}),
			"GH-3",
		);
		if (!out.ok) throw new Error(out.error);
		expect(out.result).toMatchObject({
			question: "Shout?",
			options: ["Yes", "No"],
			recommended: 1,
		});
		expect(out.result.questions).toBeUndefined();
	});

	it("asks a question given both as `question` and in `questions` once", () => {
		const out = parseResult(
			JSON.stringify({
				...base,
				question: "Shout?",
				questions: [{ question: "shout" }, { question: "Sign off?" }],
			}),
			"GH-3",
		);
		if (!out.ok) throw new Error(out.error);
		expect(out.result.questions?.map((q) => q.question)).toEqual([
			"Shout?",
			"Sign off?",
		]);
	});

	it("still refuses a park with no question at all", () => {
		const out = parseResult(JSON.stringify(base), "GH-3");
		expect(out.ok).toBe(false);
	});

	it("numbers questions without options plainly", () => {
		expect(askedText([{ question: "A?" }, { question: "B?" }])).toBe(
			"1. A?\n2. B?",
		);
	});
});

describe("answer rounds in insights", () => {
	const row = (child: string, by: string) => ({
		at: "2026-10-01T09:00:00.000Z",
		child,
		attempt: 1,
		stage: "decision" as const,
		status: "answer",
		data: { kind: "parked", by },
	});
	/** A park and the answer it went on with: one round. */
	const park = (child: string, by: string) => [
		{
			at: "2026-10-01T09:00:00.000Z",
			child,
			attempt: 1,
			stage: "result" as const,
			status: "parked",
			data: { message: "Which greeting?" },
		},
		row(child, by),
	];
	const runOf = (key: string, children: string[], rows: object[]) =>
		({
			key,
			dir: "",
			rows,
			plan: { key, children: children.map((c) => ({ key: c })) },
		}) as unknown as Run;
	const runs = () => [
		runOf(
			"GH-1",
			["GH-2", "GH-3"],
			[
				...park("GH-2", "person"),
				...park("GH-3", "rule"),
				...park("GH-3", "person"),
			],
		),
		runOf("GH-5", ["GH-6"], park("GH-6", "default")),
		runOf("GH-7", ["GH-8"], []),
	];

	it("counts rounds per run and child, most first, with the share answered by rule", () => {
		expect(answerRounds(runs(), 4)).toEqual({
			rounds: 4,
			byRule: 1,
			byDefault: 1,
			ruleShare: 25,
			perChild: 1,
			mostInRun: 3,
			mostForChild: 2,
		});
		expect(runAnswerRounds(runs())).toEqual([
			{
				run: "GH-1",
				rounds: 3,
				children: [
					{ child: "GH-3", rounds: 2 },
					{ child: "GH-2", rounds: 1 },
				],
			},
			{ run: "GH-5", rounds: 1, children: [{ child: "GH-6", rounds: 1 }] },
		]);
		expect(answerRounds([runOf("GH-7", ["GH-8"], [])], 1)).toBeUndefined();
	});

	it("counts a park answered again before the child went on as one round, by the answer that stood", () => {
		const replaced = runOf(
			"GH-1",
			["GH-2"],
			[...park("GH-2", "default"), row("GH-2", "person")],
		);
		expect(answerRounds([replaced], 1)).toMatchObject({
			rounds: 1,
			byDefault: 0,
		});
	});

	it("names runs and children only in the detail", () => {
		const plain = insights(runs());
		expect(plain.totals.answerRounds?.rounds).toBe(4);
		expect(JSON.stringify(plain)).not.toContain("GH-");
		const text = renderInsights(plain);
		expect(text).toContain("Answer rounds");
		expect(text).toContain("answered by rule 1 (25%) · by default 1");
		expect(text).not.toContain("GH-1 —");
		const detailed = renderInsights(insights(runs(), true));
		expect(detailed).toContain("GH-1 — 3 round(s): GH-3 2, GH-2 1");
	});
});

/** Answers given before the run in `dir`, at the epic: no child asked them. */
const preRun = (dir: string, ...qa: [string, string][]) =>
	writeFileSync(
		join(dir, "questions.json"),
		JSON.stringify(
			qa.map(([question, answer], i) => ({
				id: `GH-1/open-${i + 1}`,
				kind: "open",
				question,
				answer,
			})),
		),
	);

describe("applying a parked result", () => {
	const setup = () => {
		const h = home();
		const dir = run(h, "GH-1");
		writeFileSync(
			join(dir, "env-GH-3.json"),
			JSON.stringify({
				worktree: "/wt/GH-3",
				branch: "portia/GH-3",
				db: "d",
				port: 1,
				envFile: "/x",
			}),
		);
		preRun(dir, ["Which greeting?", "Hello."]);
		const { exec } = fakeExec((c) =>
			c.args[0] === "rev-parse"
				? { stdout: "abc1234fff\n" }
				: c.args[0] === "diff"
					? { stdout: "" }
					: undefined,
		);
		const onPark = vi.fn(async () => undefined);
		return {
			dir,
			onPark,
			ctx: {
				exec,
				profile: {
					...testProfile(),
					questions: { defaultAfterMinutes: 30 },
				},
				dir,
				parent: "GH-1",
				tracker: { comment: async () => undefined },
				touches: ["src/a/**"],
				siblings: [{ key: "GH-5", touches: ["src/b/**"] }],
				attempt: 1,
				requestedModel: "sonnet",
				onPark,
			},
		};
	};
	const parkedOn = (question: string) => ({
		ok: true as const,
		result: {
			child: "GH-3",
			status: "parked" as const,
			head: "abc1234",
			gates: { task: "pass" as const, exit: "pass" as const },
			evidence: {},
			question,
			options: ["Hi", "Hello"],
			recommended: 1,
			safeDefault: true as const,
		},
	});

	it("answers a question settled earlier by rule, and tells no one", async () => {
		const s = setup();
		await applyOutcome(parkedOn("Which greeting?"), "GH-3", s.ctx);
		const last = readRows(s.dir).rows.at(-1);
		expect(last).toMatchObject({
			child: "GH-3",
			stage: "decision",
			data: { kind: "parked", by: "rule", answer: "Hello." },
		});
		expect(s.onPark).not.toHaveBeenCalled();
	});

	it("sends a question a sibling had answered in this run to the person", async () => {
		const s = setup();
		answered(s.dir, "GH-4", "Should I proceed?", "Yes.");
		expect(knownAnswers(s.dir).find((k) => k.child === "GH-4")?.run).toBe(
			"GH-1",
		);
		await applyOutcome(parkedOn("Should I proceed?"), "GH-3", s.ctx);
		expect(
			readRows(s.dir).rows.some(
				(r) => r.child === "GH-3" && r.data?.by === "rule",
			),
		).toBe(false);
		expect(s.onPark).toHaveBeenCalled();
	});

	it("leaves a question naming a sibling to wait on it: no rule, no default", async () => {
		for (const question of [
			"Which greeting? GH-5 decides it.",
			"Which greeting? It lives in src/b/greet.ts.",
		]) {
			const s = setup();
			preRun(s.dir, [question, "Hello."]);
			await applyOutcome(parkedOn(question), "GH-3", s.ctx);
			const rows = readRows(s.dir).rows.filter((r) => r.child === "GH-3");
			expect(rows.map((r) => r.stage)).toEqual(["result"]);
			expect(rows[0]?.data?.defaultAt).toBeUndefined();
			expect(s.onPark).toHaveBeenCalledOnce();
		}
	});

	it("waits on a sibling named in any question or option: no rule, no default", async () => {
		const s = setup();
		preRun(s.dir, ["Which greeting?", "Hello."], ["Which file?", "src/a/x.ts"]);
		const base = parkedOn("Which greeting?").result;
		await applyOutcome(
			{
				ok: true,
				result: {
					...base,
					question: "Which greeting?",
					questions: [
						{
							question: "Which greeting?",
							options: ["Hi", "Hello"],
							recommended: 1,
							safeDefault: true,
						},
						{
							question: "Which file?",
							options: ["src/a/x.ts", "src/b/greet.ts"],
							recommended: 0,
							safeDefault: true,
						},
					],
				},
			},
			"GH-3",
			s.ctx,
		);
		const rows = readRows(s.dir).rows.filter((r) => r.child === "GH-3");
		expect(rows.map((r) => r.stage)).toEqual(["result"]);
		expect(rows[0]?.data?.defaultAt).toBeUndefined();
		expect(s.onPark).toHaveBeenCalledOnce();
	});

	it("sends a park repeated on one head to the person, not to an earlier answer", async () => {
		const s = setup();
		for (const attempt of [1, 2])
			appendRow(s.dir, {
				child: "GH-3",
				attempt,
				stage: "result",
				status: "parked",
				data: { message: "Which greeting?", head: "abc1234fff" },
			});
		await applyOutcome(parkedOn("Which greeting?"), "GH-3", {
			...s.ctx,
			attempt: 3,
		});
		const last = readRows(s.dir).rows.at(-1);
		expect(last).toMatchObject({ child: "GH-3", stage: "result", attempt: 3 });
		expect(s.onPark).toHaveBeenCalledOnce();
	});

	it("sets a default deadline only for a question the worker marked safe", async () => {
		const s = setup();
		const { safeDefault: _, ...unsafe } = parkedOn("Shout?").result;
		await applyOutcome({ ok: true, result: unsafe }, "GH-3", s.ctx);
		expect(readRows(s.dir).rows.at(-1)?.data?.defaultAt).toBeUndefined();
		const t = setup();
		await applyOutcome(parkedOn("Shout?"), "GH-3", t.ctx);
		expect(typeof readRows(t.dir).rows.at(-1)?.data?.defaultAt).toBe("string");
	});
});
