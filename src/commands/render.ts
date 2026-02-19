import { parseArgs } from "node:util";
import { YAML_OPTS, renderPipeline } from "../engine/renderPipeline.ts";
import path from "path";
import { readFile } from "fs/promises";
import * as YAML from "yaml";
import { debug } from "node:console";

// import { readdir, readFile } from "fs/promises";
// import path from "path";
// import * as YAML from "yaml";

async function loadInput(
  inputDirectory: string,
  inputFile: string = "yak.yaml",
) {
  const fullInputFile = path.join(inputDirectory, inputFile);
  const rawContent = await readFile(fullInputFile, "utf-8");
  const doc = YAML.parse(rawContent, YAML_OPTS);
  if (!doc || typeof doc !== "object") {
    throw new Error(`Expected input file to contain a YAML map, got ${doc}`);
  }
  if (!("sources" in doc)) {
    throw new Error(`Input file missing required "sources" key`);
  }
  if (!("envs" in doc)) {
    throw new Error(`Input file missing required "envs" key`);
  }
  return {
    sources: doc.sources,
    envs: doc.envs,
  };
  // debugger;
  // if (!(doc instanceof YAML.Document)) {
  //   throw new Error(
  //     `Expected input file to contain a single YAML document, got ${doc}`,
  //   );
  // }
  // if (!(doc.content instanceof YAML.YAMLMap)) {
  //   throw new Error(
  //     `Expected input file to contain a YAML map, got ${doc.content}`,
  //   );
  // }
  // if (!doc.content.has("sources")) {
  //   throw new Error(`Input file missing required "sources" key`);
  // }
  // if (!doc.content.has("envs")) {
  //   throw new Error(`Input file missing required "envs" key`);
  // }
  // return doc.content.toJSON() as {
  //   sources: string[];
  //   envs: string[];
  // };
}

export async function runRender(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      env: { type: "string" },
      out: { type: "string", default: "dist" },
      emit: { type: "string", multiple: true },
      explain: { type: "boolean", default: false },
      strict: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const input = positionals[0];
  if (!input) {
    throw new Error("Input path required");
  }

  const inputData = await loadInput(input);

  await renderPipeline({
    projectFolder: input,
    sources: inputData.sources,
    envs: inputData.envs,
    outDir: values.out ?? "out",
  });
}
