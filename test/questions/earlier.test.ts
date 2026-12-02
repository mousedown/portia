import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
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
import { askedText, parseResult } from "../../src/result/parse";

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

	it("leaves out a child's own answers in this run: they did not settle its question", () => {
		const h = home();
		const now = run(h, "GH-1", "app");
		answered(now, "GH-3", "Which greeting?", "Hi.");
		answered(now, "GH-4", "Which greeting?", "Hello.");
		expect(
			knownAnswers(now, { home: h, except: "GH-3" }).map((k) => k.child),
		).toEqual(["GH-4"]);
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
				},
			]),
		).toEqual([{ question: "Which greeting?", answer: "Hello" }]);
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
		])
			expect(
				recommendedAnswers([
					{ question, options: ["Yes", "No"], recommended: 0 },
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
	const runOf = (
		key: string,
		children: string[],
		rows: ReturnType<typeof row>[],
	) =>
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
			[row("GH-2", "person"), row("GH-3", "rule"), row("GH-3", "person")],
		),
		runOf("GH-5", ["GH-6"], [row("GH-6", "default")]),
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
