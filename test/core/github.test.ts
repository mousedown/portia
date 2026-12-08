import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ProfileSchema, testProfile } from "../../src/core/config";
import { realExec, useSpawner, withNetRetry } from "../../src/core/exec";
import { PortiaProblem } from "../../src/core/exit";
import {
	githubBudget,
	githubToken,
	reserveOf,
	useGithub,
	withGithubToken,
	workerGithubToken,
} from "../../src/core/github";
import { type Procs, startWorker } from "../../src/worker/detached";
import { type ExecCall, fakeExec } from "../helpers/fake-exec";

const T0 = Date.parse("2026-12-08T10:00:00Z");

function clock(start = T0) {
	const c = {
		t: start,
		waits: [] as number[],
		now: () => c.t,
		sleep: async (ms: number) => {
			c.waits.push(ms);
			c.t += ms;
		},
	};
	return c;
}

const limits = (
	core: { remaining: number; limit?: number; reset?: number },
	graphql = core,
) =>
	JSON.stringify({
		resources: Object.fromEntries(
			[
				["core", core],
				["graphql", graphql],
			].map(([k, v]) => [
				k,
				{
					limit: (v as { limit?: number }).limit ?? 5000,
					remaining: (v as { remaining: number }).remaining,
					reset: (v as { reset?: number }).reset ?? T0 / 1000 + 600,
				},
			]),
		),
	});

const isRateRead = (c: ExecCall) =>
	c.cmd === "gh" && c.args[0] === "api" && c.args[1] === "rate_limit";
const RATE_LIMITED = {
	code: 1,
	stderr: "gh: API rate limit exceeded for user ID 1. (HTTP 403)",
};

describe("the token command", () => {
	it("runs once, keeps the token for 50 minutes, then runs again", async () => {
		const c = clock();
		let n = 0;
		const f = fakeExec(() => ({ stdout: `tok-${++n}\n` }));
		const token = githubToken(["acme-token", "github"], {
			run: f.exec,
			now: c.now,
		});
		expect(await token()).toBe("tok-1");
		c.t += 49 * 60_000;
		expect(await token()).toBe("tok-1");
		expect(f.calls.map(f.line)).toEqual(["acme-token github"]);
		c.t += 60_000;
		expect(await token()).toBe("tok-2");
		expect(f.calls).toHaveLength(2);
	});

	it("refreshes five minutes before the expiresAt the command reports", async () => {
		const c = clock();
		let n = 0;
		const f = fakeExec(() => ({
			stdout: JSON.stringify({
				token: `tok-${++n}`,
				expiresAt: new Date(c.t + 20 * 60_000).toISOString(),
			}),
		}));
		const token = githubToken(["mint"], { run: f.exec, now: c.now });
		expect(await token()).toBe("tok-1");
		c.t += 14 * 60_000;
		expect(await token()).toBe("tok-1");
		c.t += 60_000;
		expect(await token()).toBe("tok-2");
	});

	it("runs the command once for callers that ask at the same time", async () => {
		const f = fakeExec(() => ({ stdout: "tok" }));
		const token = githubToken(["mint"], { run: f.exec });
		expect(await Promise.all([token(), token(), token()])).toEqual([
			"tok",
			"tok",
			"tok",
		]);
		expect(f.calls).toHaveLength(1);
	});

	it("fails naming the command, never printing the token", async () => {
		const failing = fakeExec(() => ({
			code: 2,
			stdout: "ghs_secret",
			stderr: "not signed in",
		}));
		const err = await githubToken(["mint", "--repo", "x"], {
			run: failing.exec,
		})().catch((e) => e);
		expect(err).toBeInstanceOf(PortiaProblem);
		expect(err.message).toContain("`mint --repo x`");
		expect(err.message).toContain("not signed in");
		expect(err.message).not.toContain("ghs_secret");
		const empty = fakeExec(() => ({ stdout: "\n" }));
		await expect(githubToken(["mint"], { run: empty.exec })()).rejects.toThrow(
			/`mint` printed no token/,
		);
		const missing = fakeExec(() => ({ stdout: '{"expiresAt":"x"}' }));
		await expect(
			githubToken(["mint"], { run: missing.exec })(),
		).rejects.toThrow(/printed no token/);
	});
});

describe("GH_TOKEN", () => {
	it("goes on every gh call and on nothing else", async () => {
		const f = fakeExec();
		const exec = withGithubToken(f.exec, async () => "tok");
		await exec("gh", ["pr", "view", "1"], { env: { GH_TOKEN: "old", A: "1" } });
		await exec("git", ["fetch"]);
		expect(f.calls[0]?.env).toEqual({ GH_TOKEN: "tok", A: "1" });
		expect(f.calls[1]?.env).toBeUndefined();
	});

	it("reaches gh calls through realExec and the env of a worker Portia starts", async () => {
		const spawned = fakeExec((c) =>
			isRateRead(c) ? { stdout: limits({ remaining: 4000 }) } : {},
		);
		const mint = fakeExec(() => ({ stdout: "tok-app" }));
		const restoreSpawner = useSpawner(spawned.exec);
		const remove = useGithub({ tokenCommand: ["mint"] }, { run: mint.exec });
		try {
			await realExec("gh", ["pr", "view", "7"]);
			await realExec("git", ["status"]);
			const gh = spawned.calls.filter((c) => c.cmd === "gh");
			expect(gh.map(spawned.line)).toEqual([
				"gh api rate_limit",
				"gh pr view 7",
			]);
			expect(gh.every((c) => c.env?.GH_TOKEN === "tok-app")).toBe(true);
			expect(spawned.calls.find((c) => c.cmd === "git")?.env).toBeUndefined();

			const token = await workerGithubToken();
			let env: Record<string, string | undefined> | undefined;
			const procs: Procs = {
				start: (_c, _a, o) => {
					env = o.env;
					return 4242;
				},
				alive: () => true,
				stop: () => {},
			};
			startWorker(
				{
					dir: mkdtempSync(join(tmpdir(), "portia-gh-")),
					key: "ACME-2",
					attempt: 1,
					role: "child",
					model: "sonnet",
					worktree: "/wt/ACME-2",
					brief: "b",
					workers: testProfile().workers,
					denyRules: [],
					githubToken: token,
				},
				procs,
			);
			expect(env?.GH_TOKEN).toBe("tok-app");
			expect(mint.calls).toHaveLength(1);
		} finally {
			remove();
			restoreSpawner();
		}
	});
});

describe("with no github config", () => {
	it("adds no token to a gh call or a worker, and passes the call through", async () => {
		expect(testProfile().github).toBeUndefined();
		const spawned = fakeExec((c) =>
			isRateRead(c)
				? { stdout: limits({ remaining: 4000 }) }
				: { stdout: "out", stderr: "" },
		);
		const restoreSpawner = useSpawner(spawned.exec);
		const remove = useGithub(undefined);
		try {
			const r = await realExec("gh", ["pr", "view", "7"], { env: { A: "1" } });
			expect(r).toEqual({ code: 0, stdout: "out", stderr: "" });
			const view = spawned.calls.find((c) => c.args[0] === "pr");
			expect(view?.env).toEqual({ A: "1" });
			expect(await workerGithubToken()).toBeUndefined();
		} finally {
			remove();
			restoreSpawner();
		}
	});

	it("validates the profile block, rejecting an empty command and unknown keys", () => {
		const base = testProfile();
		expect(
			ProfileSchema.parse({ ...base, github: { tokenCommand: ["mint"] } })
				.github,
		).toEqual({ tokenCommand: ["mint"] });
		expect(
			ProfileSchema.safeParse({ ...base, github: { tokenCommand: [] } })
				.success,
		).toBe(false);
		expect(
			ProfileSchema.safeParse({ ...base, github: { token: "x" } }).success,
		).toBe(false);
	});
});

describe("the reserve", () => {
	it("is max(100, 10% of the limit) unless the profile sets one", () => {
		expect(reserveOf(5000)).toBe(500);
		expect(reserveOf(60)).toBe(100);
		expect(reserveOf(5000, 20)).toBe(20);
	});

	it("reads rate_limit at first use and again every N calls", async () => {
		const f = fakeExec((c) =>
			isRateRead(c) ? { stdout: limits({ remaining: 4000 }) } : {},
		);
		const exec = githubBudget({ every: 3, log: () => {} }).wrap(f.exec);
		for (let i = 0; i < 7; i++) await exec("gh", ["api", `repos/o/r/${i}`]);
		await exec("git", ["fetch"]);
		expect(f.calls.filter(isRateRead)).toHaveLength(3);
		expect(f.calls.map(f.line).slice(0, 5)).toEqual([
			"gh api rate_limit",
			"gh api repos/o/r/0",
			"gh api repos/o/r/1",
			"gh api repos/o/r/2",
			"gh api rate_limit",
		]);
	});

	it("waits for the reset at the reserve, logging one line, then goes on", async () => {
		const c = clock();
		const reset = T0 / 1000 + 600;
		let reads = 0;
		const f = fakeExec((call) =>
			isRateRead(call)
				? {
						stdout:
							++reads === 1
								? limits({ remaining: 4000 }, { remaining: 500, reset })
								: limits(
										{ remaining: 4000 },
										{ remaining: 5000, reset: reset + 3600 },
									),
					}
				: {},
		);
		const logs: string[] = [];
		const exec = githubBudget({
			now: c.now,
			sleep: c.sleep,
			log: (s) => logs.push(s),
		}).wrap(f.exec);
		const r = await exec("gh", ["pr", "list"]);
		expect(r.code).toBe(0);
		expect(c.waits).toEqual([605_000]);
		expect(logs).toEqual([
			"GitHub graphql allowance at 500 of 5000, the reserve is 500; waiting until 2026-12-08T10:10:05.000Z",
		]);
		expect(f.calls.map(f.line)).toEqual([
			"gh api rate_limit",
			"gh api rate_limit",
			"gh pr list",
		]);
	});

	it("reads the server again before waiting on its own count, since other processes spend the allowance", async () => {
		const c = clock();
		let reads = 0;
		const f = fakeExec((call) =>
			isRateRead(call)
				? {
						stdout: limits({
							remaining: ++reads === 1 ? 501 : 3000,
						}),
					}
				: {},
		);
		const exec = githubBudget({
			now: c.now,
			sleep: c.sleep,
			log: () => {},
		}).wrap(f.exec);
		await exec("gh", ["api", "a"]);
		await exec("gh", ["api", "b"]);
		expect(c.waits).toEqual([]);
		expect(f.calls.filter(isRateRead)).toHaveLength(2);
	});

	it("goes on when rate_limit cannot be read", async () => {
		const f = fakeExec((c) => (isRateRead(c) ? { code: 1 } : {}));
		const exec = githubBudget({ log: () => {} }).wrap(f.exec);
		expect((await exec("gh", ["pr", "view", "1"])).code).toBe(0);
	});
});

describe("a rate-limit failure", () => {
	it("on a read waits for the reset and runs it again, without spending a backoff attempt", async () => {
		const c = clock();
		const reset = T0 / 1000 + 900;
		let reads = 0;
		let views = 0;
		const f = fakeExec((call) => {
			if (isRateRead(call))
				return {
					stdout: limits(
						{ remaining: 4000 },
						++reads === 1
							? { remaining: 2000 }
							: reads === 2
								? { remaining: 0, reset }
								: { remaining: 5000, reset: reset + 3600 },
					),
				};
			return ++views === 1 ? RATE_LIMITED : { stdout: "ok" };
		});
		const logs: string[] = [];
		const backoff: number[] = [];
		const exec = withNetRetry(
			githubBudget({
				now: c.now,
				sleep: c.sleep,
				log: (s) => logs.push(s),
			}).wrap(f.exec),
			{ sleep: async (ms) => void backoff.push(ms), log: () => {} },
		);
		const r = await exec("gh", ["pr", "view", "3"]);
		expect(r.stdout).toBe("ok");
		expect(backoff).toEqual([]);
		expect(c.waits).toEqual([905_000]);
		expect(logs).toHaveLength(1);
		expect(f.calls.map(f.line)).toEqual([
			"gh api rate_limit",
			"gh pr view 3",
			"gh api rate_limit",
			"gh api rate_limit",
			"gh pr view 3",
		]);
	});

	it("on a write is returned at once and never run again", async () => {
		const c = clock();
		const f = fakeExec((call) =>
			isRateRead(call) ? { stdout: limits({ remaining: 4000 }) } : RATE_LIMITED,
		);
		const exec = withNetRetry(
			githubBudget({ now: c.now, sleep: c.sleep, log: () => {} }).wrap(f.exec),
			{ sleep: async () => {}, log: () => {} },
		);
		const r = await exec("gh", ["pr", "create", "--title", "t"]);
		expect(r.code).toBe(1);
		expect(c.waits).toEqual([]);
		expect(f.calls.filter((x) => x.args[0] === "pr")).toHaveLength(1);
	});

	it("makes the next write read the allowance first, and wait for the reset when it is below the reserve", async () => {
		const c = clock();
		const reset = T0 / 1000 + 300;
		let reads = 0;
		let posts = 0;
		const f = fakeExec((call) => {
			if (isRateRead(call)) {
				reads++;
				return {
					stdout: limits(
						reads === 1 || reads >= 3
							? { remaining: reads >= 3 ? 5000 : 4000, reset: reset + 3600 }
							: { remaining: 3, reset },
					),
				};
			}
			return ++posts === 1 ? RATE_LIMITED : {};
		});
		const exec = githubBudget({
			now: c.now,
			sleep: c.sleep,
			log: () => {},
		}).wrap(f.exec);
		const post = ["api", "-X", "POST", "repos/o/r/issues/1/comments"];
		expect((await exec("gh", post)).code).toBe(1);
		expect((await exec("gh", post)).code).toBe(0);
		expect(c.waits).toEqual([305_000]);
		expect(f.calls.map(f.line)).toEqual([
			"gh api rate_limit",
			`gh ${post.join(" ")}`,
			"gh api rate_limit",
			"gh api rate_limit",
			`gh ${post.join(" ")}`,
		]);
	});

	it("on a read with allowance left waits a minute, as for a secondary limit, and gives up after a few", async () => {
		const c = clock();
		const f = fakeExec((call) =>
			isRateRead(call)
				? { stdout: limits({ remaining: 4000 }) }
				: {
						code: 1,
						stderr: "You have exceeded a secondary rate limit (HTTP 403)",
					},
		);
		const exec = githubBudget({
			now: c.now,
			sleep: c.sleep,
			log: () => {},
		}).wrap(f.exec);
		const r = await exec("gh", ["api", "repos/o/r"]);
		expect(r.code).toBe(1);
		expect(c.waits).toEqual([60_000, 60_000, 60_000]);
		expect(f.calls.filter((x) => x.args[1] === "repos/o/r")).toHaveLength(4);
	});
});
