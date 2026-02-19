#!/usr/bin/env -S npx tsx
import { runRender } from "./commands/render.ts";

await runRender(process.argv.slice(2));
