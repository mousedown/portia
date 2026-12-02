import { describe, expect, test } from "vitest";
import { testProfile } from "../../src/core/config";
import { editedTouches } from "../../src/result/edited";
import { splitOutside } from "../../src/result/ripples";

const profile = testProfile();

describe("editedTouches", () => {
	test("a sibling owns only the files of its touches it has changed", () => {
		const s = editedTouches(
			"/runs",
			{ key: "B", touches: ["src/a.ts", "src/lib/**"] },
			"epic/P",
			() => ["src/lib/x.ts", "README.md"],
		);
		expect(s.touches).toEqual(["src/lib/x.ts"]);
	});

	test("a file the sibling owns but has not edited no longer blocks", () => {
		const sibling = editedTouches(
			"/runs",
			{ key: "B", touches: ["src/a.ts"] },
			"epic/P",
			() => [],
		);
		const split = splitOutside(["src/a.ts"], profile, [sibling]);
		expect(split.blockers.filter((b) => b.sibling)).toEqual([]);
	});

	test("a file the sibling has edited still blocks", () => {
		const sibling = editedTouches(
			"/runs",
			{ key: "B", touches: ["src/**"] },
			"epic/P",
			() => ["src/a.ts"],
		);
		const split = splitOutside(["src/a.ts"], profile, [sibling]);
		expect(split.blockers).toEqual([{ file: "src/a.ts", sibling: "B" }]);
	});

	test("an unreadable worktree keeps every file of the touches", () => {
		const s = { key: "B", touches: ["src/**"] };
		expect(editedTouches("/runs", s, "epic/P", () => null)).toEqual(s);
	});

	test("a path with glob characters matches only itself", () => {
		const sibling = editedTouches(
			"/runs",
			{ key: "B", touches: ["app/**"] },
			"epic/P",
			() => ["app/[id].tsx"],
		);
		expect(
			splitOutside(["app/i.tsx"], profile, [sibling]).blockers.filter(
				(b) => b.sibling,
			),
		).toEqual([]);
		expect(splitOutside(["app/[id].tsx"], profile, [sibling]).blockers).toEqual(
			[{ file: "app/[id].tsx", sibling: "B" }],
		);
	});
});
