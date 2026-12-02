import { describe, expect, it } from "vitest";
import { tooSmall } from "../../src/plan/size";

describe("tooSmall", () => {
	it("says nothing with no threshold", () => {
		expect(tooSmall("GH-1", 1, {})).toBeUndefined();
	});

	it("says nothing at or above the threshold", () => {
		expect(tooSmall("GH-1", 5, { minChildren: 5 })).toBeUndefined();
	});

	it("names the count, the threshold and the way past it below it", () => {
		const said = tooSmall("GH-1", 1, { minChildren: 5 });
		expect(said).toContain("GH-1 has 1 child,");
		expect(said).toContain("minChildren of 5");
		expect(said).toContain("--force");
	});
});
