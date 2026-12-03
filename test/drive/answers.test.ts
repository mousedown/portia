import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ANSWERS_LOCK, recordParkAnswer } from "../../src/core/park-answer";
import { appendRow, readRows } from "../../src/core/runlog";
import type { RunRow } from "../../src/core/types";
import {
	nextDefault,
	releaseDueDefaults,
	takeDefault,
} from "../../src/drive/answers";
import { answerNote } from "../../src/drive/steps";
import type { Stop } from "../../src/drive/types";
import { withLock } from "../../src/gate/lock";

const DUE = "2026-10-01T10:00:00.000Z";
const AFTER = Date.parse("2026-10-01T10:00:01.000Z");
const BEFORE = Date.parse("2026-10-01T09:59:00.000Z");

/** A run whose GH-3 parked with `questions`, taking defaults from DUE when `defaultAt` is set. */
function parked(questions: unknown[], defaultAt: string | null = DUE) {
	const dir = mkdtempSync(join(tmpdir(), "portia-answers-"));
	appendRow(dir, {
		at: "2026-10-01T09:00:00.000Z",
		child: "GH-3",
		attempt: 1,
		stage: "dispatched",
	});
	appendRow(dir, {
		at: "2026-10-01T09:30:00.000Z",
		child: "GH-3",
		attempt: 1,
		stage: "result",
		status: "parked",
		data: {
			message: "Which greeting?",
			questions,
			...(defaultAt ? { defaultAt } : {}),
		},
	});
	return dir;
}

const decisions = (dir: string) =>
	readRows(dir).rows.filter((r) => r.stage === "decision");

const greeting = [
	{
		question: "Which greeting?",
		options: ["Hi", "Hello"],
		recommended: 1,
		safeDefault: true,
	},
];

describe("takeDefault", () => {
	it("takes the worker's recommendation once the deadline passes, and records it as a default", () => {
		const dir = parked(greeting);
		expect(takeDefault(dir, "GH-3", AFTER)).toEqual({
			answer: "Hello",
			defaultAt: DUE,
		});
		expect(decisions(dir)).toEqual([
			expect.objectContaining({
				child: "GH-3",
				attempt: 1,
				status: "answer",
				data: {
					kind: "parked",
					by: "default",
					answer: "Hello",
					why: "Which greeting?",
					defaultAt: DUE,
				},
			}),
		]);
		// Answered now: nothing waits, so nothing more is taken.
		expect(takeDefault(dir, "GH-3", AFTER)).toBeUndefined();
		expect(decisions(dir)).toHaveLength(1);
	});

	it("takes nothing before the deadline", () => {
		const dir = parked(greeting);
		expect(takeDefault(dir, "GH-3", BEFORE)).toBeUndefined();
		expect(decisions(dir)).toEqual([]);
	});

	it("takes its default under the answers lock, so it never lands on an answer being recorded", async () => {
		const dir = parked(greeting);
		// Held by another call chain, as a writer mid-answer would hold it.
		let free = () => {};
		const held = withLock(
			dir,
			() => new Promise<void>((done) => (free = done)),
			{ name: ANSWERS_LOCK },
		);
		expect(() => takeDefault(dir, "GH-3", AFTER)).toThrow(/lock/);
		expect(() => recordParkAnswer(dir, "GH-3", "Hi")).toThrow(/lock/);
		free();
		await held;
		expect(decisions(dir)).toEqual([]);
		recordParkAnswer(dir, "GH-3", "Hi");
		expect(takeDefault(dir, "GH-3", AFTER)).toBeUndefined();
		expect(decisions(dir).map((r) => r.data?.by)).toEqual(["person"]);
	});

	it("takes nothing without a deadline: the profile left defaults off", () => {
		const dir = parked(greeting, null);
		expect(takeDefault(dir, "GH-3", AFTER)).toBeUndefined();
	});

	it("takes nothing once the person has answered", () => {
		const dir = parked(greeting);
		appendRow(dir, {
			child: "GH-3",
			attempt: 1,
			stage: "decision",
			status: "answer",
			data: { kind: "parked", by: "person", answer: "Hi" },
		});
		expect(takeDefault(dir, "GH-3", AFTER)).toBeUndefined();
		expect(decisions(dir)).toHaveLength(1);
	});

	it("answers several questions together, each with its recommendation", () => {
		const dir = parked([
			...greeting,
			{
				question: "Shout?",
				options: ["Yes", "No"],
				recommended: 1,
				safeDefault: true,
			},
		]);
		expect(takeDefault(dir, "GH-3", AFTER)?.answer).toBe(
			"- Which greeting? Answer: Hello\n- Shout? Answer: No",
		);
	});
});

describe("waiting on a default", () => {
	const park = (extra: Partial<Stop> = {}): Stop =>
		({
			kind: "parked",
			child: "GH-3",
			attempt: 1,
			question: "Which greeting?",
			...extra,
		}) as Stop;
	const rowsOf = (dir: string) => readRows(dir).rows;

	it("drive waits until the earliest held park's default, rather than stop", () => {
		const rows = rowsOf(parked(greeting));
		expect(nextDefault(new Map([["GH-3", park()]]), rows)).toBe(
			Date.parse(DUE),
		);
	});

	it("drive still waits for a held park's default while another held stop needs someone", () => {
		const rows = rowsOf(parked(greeting));
		const error: Stop = { kind: "error", message: "boom" };
		const human = park({ child: "GH-4" } as Partial<Stop>);
		const held = new Map([
			["GH-4", human],
			["GH-3", park()],
			["GH-5", error],
		]);
		expect(nextDefault(held, rows)).toBe(Date.parse(DUE));
		// Once the default is taken, only stops that need someone are left: drive stops.
		releaseDueDefaults(held, rows, AFTER);
		expect([...held.keys()]).toEqual(["GH-4", "GH-5"]);
		expect(nextDefault(held, rows)).toBeUndefined();
	});

	it("drive stops as before when no held park takes a default", () => {
		const rows = rowsOf(parked(greeting));
		expect(nextDefault(new Map(), rows)).toBeUndefined();
		// No deadline, no safe recommendation, or a park drive stopped asking on.
		expect(
			nextDefault(new Map([["GH-3", park()]]), rowsOf(parked(greeting, null))),
		).toBeUndefined();
		expect(
			nextDefault(
				new Map([["GH-3", park()]]),
				rowsOf(parked([{ ...greeting[0], safeDefault: false }])),
			),
		).toBeUndefined();
		expect(
			nextDefault(
				new Map([["GH-3", park({ repeats: [] } as Partial<Stop>)]]),
				rows,
			),
		).toBeUndefined();
	});

	it("releases a held park once its default is due, so drive asks again and takes it", () => {
		const rows = rowsOf(parked(greeting));
		const held = new Map([["GH-3", park()]]);
		releaseDueDefaults(held, rows, BEFORE);
		expect(held.has("GH-3")).toBe(true);
		releaseDueDefaults(held, rows, AFTER);
		expect(held.has("GH-3")).toBe(false);
	});

	it("keeps a held park drive stopped asking on, though its default is due", () => {
		const rows = rowsOf(parked(greeting));
		const held = new Map([["GH-3", park({ repeats: [] } as Partial<Stop>)]]);
		releaseDueDefaults(held, rows, AFTER);
		expect(held.has("GH-3")).toBe(true);
	});
});

describe("answerNote", () => {
	const decision = (data: Record<string, unknown>) =>
		({ at: "", child: "GH-3", attempt: 1, stage: "decision", data }) as RunRow;

	it("is the person's answer as given", () => {
		expect(answerNote(decision({ by: "person", answer: "Hi" }))).toBe("Hi");
	});

	it("quotes the run an answer by rule came from", () => {
		expect(
			answerNote(
				decision({
					by: "rule",
					answer: "Say hello.",
					sources: [{ run: "GH-90", child: "GH-91" }],
				}),
			),
		).toBe(
			"Say hello.\n\n(Taken from the answer the person gave to the same question on GH-90 GH-91.)",
		);
	});

	it("says a default was the worker's own recommendation", () => {
		expect(
			answerNote(decision({ by: "default", answer: "Hello", defaultAt: DUE })),
		).toContain("took your own recommendation");
	});
});
