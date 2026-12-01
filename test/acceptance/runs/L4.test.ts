import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { withLock } from "../../../src/gate/lock";
import { within } from "./support";

it("L4: Given a land holding a lock, Then a concurrent worker wait still makes progress, and no lock wait blocks drive's event loop", async () => {
	const home = mkdtempSync(join(tmpdir(), "portia-l4-"));
	// How long drive's event loop goes without a turn, sampled every 10 ms.
	let last = Date.now();
	let worst = 0;
	const beat = setInterval(() => {
		worst = Math.max(worst, Date.now() - last);
		last = Date.now();
	}, 10);
	try {
		// A land in drive's own process holds the accounts lock for 400 ms.
		let held = false;
		const land = withLock(
			home,
			async () => {
				held = true;
				await new Promise((r) => setTimeout(r, 400));
			},
			{ name: "accounts.lock" },
		);
		while (!held) await new Promise((r) => setTimeout(r, 5));
		// A worker wait in the same process, on another call chain, starts a worker: it takes
		// the next account under that lock, and keeps polling its worker while it waits.
		let polls = 0;
		const poller = setInterval(() => polls++, 50);
		const wait = withLock(
			home,
			async () => {
				clearInterval(poller);
				return { name: "default", polls };
			},
			{ name: "accounts.lock", timeoutMs: 10_000 },
		);
		const picked = await within(wait, 10_000);
		clearInterval(poller);
		await land;
		expect(picked.settled, "the wait got its account").toBe(true);
		if (picked.settled) {
			expect(picked.value).toMatchObject({ name: "default" });
			expect(
				picked.value.polls,
				"the wait polled its worker while the land held the lock",
			).toBeGreaterThan(0);
		}
		expect(worst, "the longest the event loop was blocked, in ms").toBeLessThan(
			500,
		);
	} finally {
		clearInterval(beat);
	}
});
