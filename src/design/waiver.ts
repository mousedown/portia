import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { designDir } from "./store";

export interface DesignWaiver {
	by: "person";
	reason: string;
	at: string;
}

const waiverFile = (dir: string, key: string) =>
	join(designDir(dir, key), "waiver.json");

export function readDesignWaiver(
	dir: string,
	key: string,
): DesignWaiver | undefined {
	const file = waiverFile(dir, key);
	if (!existsSync(file)) return undefined;
	const w = JSON.parse(readFileSync(file, "utf8")) as Partial<DesignWaiver>;
	return w.by === "person" &&
		typeof w.reason === "string" &&
		w.reason.trim() !== "" &&
		typeof w.at === "string"
		? { by: "person", reason: w.reason, at: w.at }
		: undefined;
}

export function writeDesignWaiver(
	dir: string,
	key: string,
	reason: string,
	at: Date = new Date(),
): DesignWaiver {
	const w: DesignWaiver = {
		by: "person",
		reason: reason.trim(),
		at: at.toISOString(),
	};
	mkdirSync(designDir(dir, key), { recursive: true });
	writeFileSync(waiverFile(dir, key), `${JSON.stringify(w, null, "\t")}\n`);
	return w;
}
