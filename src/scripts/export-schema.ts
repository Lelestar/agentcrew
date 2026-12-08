import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ConfigSchema } from "../core/config.js";

/** Writes schema.json at the package root (editor completion/validation for .crew/config.yaml). */
const out = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "schema.json");
const schema = z.toJSONSchema(ConfigSchema, { io: "input", unrepresentable: "any" });
writeFileSync(out, `${JSON.stringify({ title: "agentcrew config", ...schema }, null, 2)}\n`);
console.log(`wrote ${out}`);
