import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const SIBLING_ROOT = resolve(REPO_ROOT, "..", "acpbot");

const MIRRORED_DIRS = ["src/telegram"];
const MIRRORED_FILES = [
	"src/utils/native-core.ts",
	"src/utils/secret-redactor.ts",
	"src/utils/bounded-cache.ts",
	"src/handlers/album.ts",
];

function collectFiles(root: string, relDir: string): string[] {
	const full = join(root, relDir);
	if (!existsSync(full)) return [];
	const out: string[] = [];
	for (const entry of readdirSync(full)) {
		const entryPath = join(full, entry);
		const st = statSync(entryPath);
		if (st.isDirectory()) {
			out.push(...collectFiles(root, relative(root, entryPath)));
		} else if (st.isFile()) {
			out.push(relative(root, entryPath));
		}
	}
	return out;
}

function sha256(filePath: string): string {
	return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

if (!existsSync(SIBLING_ROOT)) {
	console.log(`skip: sibling repo not found at ${SIBLING_ROOT}`);
	process.exit(0);
}

const candidates = new Set<string>(MIRRORED_FILES);
for (const dir of MIRRORED_DIRS) {
	for (const rel of collectFiles(REPO_ROOT, dir)) candidates.add(rel);
	for (const rel of collectFiles(SIBLING_ROOT, dir)) candidates.add(rel);
}

const sorted = [...candidates].sort();
let matched = 0;
const drifted: string[] = [];
const missingLocal: string[] = [];
const missingSibling: string[] = [];

for (const rel of sorted) {
	const localPath = join(REPO_ROOT, rel);
	const siblingPath = join(SIBLING_ROOT, rel);
	const hasLocal = existsSync(localPath);
	const hasSibling = existsSync(siblingPath);
	if (!hasLocal && hasSibling) {
		missingLocal.push(rel);
	} else if (hasLocal && !hasSibling) {
		missingSibling.push(rel);
	} else if (hasLocal && hasSibling) {
		if (sha256(localPath) === sha256(siblingPath)) {
			matched++;
		} else {
			drifted.push(rel);
		}
	}
}

console.log(`parity check: ${matched} matched, ${drifted.length} drifted, ${missingLocal.length} missing in codexbot, ${missingSibling.length} missing in acpbot`);
for (const rel of drifted) console.log(`  drift: ${rel}`);
for (const rel of missingLocal) console.log(`  missing local: ${rel}`);
for (const rel of missingSibling) console.log(`  missing sibling: ${rel}`);

process.exit(drifted.length > 0 || missingLocal.length > 0 || missingSibling.length > 0 ? 1 : 0);
