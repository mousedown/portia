import { describe, expect, it } from "vitest";
import {
	classifyMiss,
	missesByKind,
	reviewBrief,
} from "../../src/insights/misses";

describe("classifyMiss", () => {
	it.each([
		["add a test for the empty basket", "missing-test"],
		["this needs a migration", "migration"],
		["no permission check here", "authorisation"],
		["missing aria label", "accessibility"],
		["something odd", "other"],
	])("%s is %s", (text, kind) => {
		expect(classifyMiss(text)).toBe(kind);
	});
});

describe("missesByKind", () => {
	it("counts the epics a kind was missed on", () => {
		const m = (file: string) => ({
			child: "GH-1",
			file,
			kind: "docs" as const,
			source: "follow-up" as const,
			text: "fix docs",
		});
		const t = missesByKind([
			{ run: "A", repo: "r", misses: [m("a"), m("b")] },
			{ run: "B", repo: "r", misses: [m("c")] },
		]).get("r");
		expect(t?.[0]).toMatchObject({ kind: "docs", count: 3, epics: 2 });
	});
	it("gives an empty brief for an unknown repository", () => {
		expect(reviewBrief("none", { home: "/nonexistent" })).toBe("");
	});
});
