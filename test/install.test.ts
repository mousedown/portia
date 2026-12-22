import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const script = join(__dirname, "../scripts/install.sh");

it("runs no other installer from the network", () => {
	const text = readFileSync(script, "utf8");
	const code = text
		.split("\n")
		.filter((l) => !l.trimStart().startsWith("#"))
		.join("\n");
	expect(code).not.toMatch(/curl[^\n]*\|\s*(ba)?sh/);
	expect(code).not.toContain("bun.sh/install");
});

it("installs no Bun whose checksum does not match", () => {
	const home = mkdtempSync(join(tmpdir(), "portia-install-"));
	const bin = join(home, "stubs");
	mkdirSync(bin);
	for (const tool of [
		"bash",
		"git",
		"uname",
		"unzip",
		"mktemp",
		"cut",
		"mkdir",
		"mv",
		"chmod",
		"ln",
		"rm",
		"dirname",
	])
		symlinkSync(
			execFileSync("which", [tool], { encoding: "utf8" }).trim(),
			join(bin, tool),
		);
	const sum = ["shasum", "sha256sum"].find(
		(t) => spawnSync("which", [t]).status === 0,
	) as string;
	symlinkSync(
		execFileSync("which", [sum], { encoding: "utf8" }).trim(),
		join(bin, sum),
	);
	const curl = join(bin, "curl");
	writeFileSync(
		curl,
		'#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && echo tampered > "$2"; shift; done\n',
	);
	chmodSync(curl, 0o755);
	const r = spawnSync("bash", [script, "--no-skills"], {
		encoding: "utf8",
		env: { HOME: home, PATH: bin, TMPDIR: tmpdir() },
	});
	expect(r.stderr).toContain("does not match its checksum");
	expect(r.status).toBe(1);
	expect(existsSync(join(home, ".bun/bin/bun"))).toBe(false);
	expect(existsSync(join(home, ".portia/src"))).toBe(false);
});

it("pins every install command in the README to one commit and its checksum", () => {
	const readme = readFileSync(join(__dirname, "../README.md"), "utf8");
	const refs = [
		...readme.matchAll(
			/raw\.githubusercontent\.com\/mousedown\/portia\/([^/]+)\/scripts\/install\.sh/g,
		),
	].map((m) => m[1] as string);
	const flags = [...readme.matchAll(/install-portia\.sh --ref (\S+)/g)].map(
		(m) => m[1] as string,
	);
	const sums = [
		...readme.matchAll(
			/echo "([0-9a-f]{64}) {2}install-portia\.sh" \| shasum -a 256 -c - &&/g,
		),
	];
	expect(refs.length).toBeGreaterThan(0);
	expect(new Set([...refs, ...flags]).size).toBe(1);
	expect(refs[0]).toMatch(/^[0-9a-f]{40}$/);
	expect(flags).toHaveLength(refs.length);
	expect(sums).toHaveLength(refs.length);
	expect(readme).not.toMatch(/curl[^\n]*\|\s*bash/);
});
