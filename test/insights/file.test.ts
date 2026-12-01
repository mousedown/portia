import { describe, expect, it } from "vitest";
import { type Filing, fileFilings } from "../../src/insights/file";
import { FakeTracker } from "../support/fake-tracker";

const filing: Filing = {
	cause: "child-gate:test",
	label: "insights:child-gate:test",
	summary: "Rework: child-gate:test",
	description: "insights-cause: child-gate:test\n\nbody",
	comment: "again",
};

class Filer extends FakeTracker {
	made = 0;
	async createIssue(o: {
		summary: string;
		description: string;
		labels?: string[];
	}) {
		const key = `GH-${900 + this.made++}`;
		this.add({
			key,
			summary: o.summary,
			description: o.description,
			blockedBy: [],
			labels: o.labels,
		});
		return key;
	}
	async searchIssues(o: { labels?: string[] }) {
		const all = await Promise.all(
			["GH-900", "GH-901"]
				.filter((k) => this.made > Number(k.slice(3)) - 900)
				.map((k) => this.issue(k)),
		);
		return all.filter(
			(i) => !i.done && (o.labels ?? []).every((l) => i.labels.includes(l)),
		);
	}
}

describe("fileFilings", () => {
	it("files once, then comments", async () => {
		const t = new Filer();
		expect((await fileFilings(t, [filing]))[0]?.action).toBe("filed");
		expect((await fileFilings(t, [filing]))[0]?.action).toBe("commented");
		expect(t.made).toBe(1);
		expect(t.writes).toEqual([
			{ kind: "comment", key: "GH-900", text: "again" },
		]);
	});

	it("does not take a closed issue for the open one", async () => {
		const t = new Filer();
		await fileFilings(t, [filing]);
		(await t.issue("GH-900")).done = true;
		expect((await fileFilings(t, [filing]))[0]?.action).toBe("filed");
	});

	it("finds the open issue when the tracker dropped its label", async () => {
		const t = new Filer();
		await fileFilings(t, [filing]);
		(await t.issue("GH-900")).labels = [];
		expect((await fileFilings(t, [filing]))[0]?.action).toBe("commented");
		expect(t.made).toBe(1);
	});

	it("does not take a longer cause's marker for this one", async () => {
		const t = new Filer();
		await fileFilings(t, [
			{ ...filing, description: "insights-cause: child-gate:test-2\n\nbody" },
		]);
		expect((await fileFilings(t, [filing]))[0]?.action).toBe("filed");
	});

	it("fails on a tracker that cannot file", async () => {
		await expect(fileFilings(new FakeTracker(), [filing])).rejects.toThrow();
	});
});
