import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { RUN_REPO_FILE } from "../../../src/core/run-repo";
import { runLog } from "../support";
import { fixtureRun, type Run, toWave1, WAVE1 } from "./support";

const [A] = WAVE1;
const LONG = 300_000;
const QUESTION = "Which greeting should it use?";
const ANSWER = "Say hello.";

let run: Run | undefined;
afterEach(async () => {
	await run?.done();
	run = undefined;
});

/** An earlier run in the same repository, whose child asked the same question and got an answer. */
function earlierRun(home: string) {
	const { dir, add } = runLog(home, "GH-90");
	writeFileSync(
		join(dir, RUN_REPO_FILE),
		JSON.stringify({ repo: "portia-fixture" }),
	);
	add(0, "GH-91", 1, "dispatched");
	add(5, "GH-91", 1, "result", {
		status: "parked",
		data: { message: QUESTION, question: QUESTION },
	});
	add(9, "GH-91", 1, "decision", {
		status: "answered",
		data: { kind: "parked", by: "person", question: QUESTION, answer: ANSWER },
	});
}

it(
	"S2: Given a child's question already answered on an earlier run in the same repository, Then the child goes on with that answer and no park",
	async () => {
		run = await fixtureRun({
			workers: { [A]: { ask: [QUESTION], unless: ANSWER } },
		});
		earlierRun(String(process.env.PORTIA_HOME));
		await toWave1(run);

		// No answers script and no person: only the earlier answer can move the child.
		const d = await run.drive();
		expect(d.result?.stop.kind, d.err).toBe("epic-ready");

		const decision = run
			.rows()
			.find((r) => r.child === A && r.stage === "decision");
		expect(decision?.data).toMatchObject({ by: "rule", answer: ANSWER });
		// The source is quoted: the earlier run it came from.
		expect(JSON.stringify(decision?.data)).toContain("GH-90");
		expect(run.count(A, "landed")).toBe(1);
	},
	LONG,
);

it(
	"S2: Given a child with three questions, Then it parks once and restarts once",
	async () => {
		const asked = [
			"Which greeting should it use?",
			"Should it shout?",
			"Does it sign off with a name?",
		];
		run = await fixtureRun({
			workers: { [A]: { ask: asked, unless: "## Answer" } },
		});
		await toWave1(run);

		const parked = await run.drive();
		expect(parked.result?.stop, parked.err).toMatchObject({
			kind: "parked",
			child: A,
		});
		// One park carries every question.
		const stop = JSON.stringify(parked.result?.stop);
		for (const q of asked) expect(stop).toContain(q);

		const note = join(run.root, "answers.txt");
		writeFileSync(note, "Hello; no; yes.\n");
		const d = await run.drive("--answer", A, "--note-file", note);
		expect(d.result?.stop.kind, d.err).toBe("epic-ready");

		expect(
			run.rows().filter((r) => r.child === A && r.status === "parked"),
		).toHaveLength(1);
		// One restart: the first attempt asked, the second did the work.
		expect(run.count(A, "dispatched")).toBe(2);
	},
	LONG,
);
