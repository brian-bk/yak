import { readdir, readFile } from "fs/promises";
import path from "path";
import * as YAML from "yaml";
import { JSONPath } from "jsonpath-plus";
import { env } from "process";

export const YAML_OPTS = {
  prettyErrors: true,
  keepSourceTokens: true,
  strict: true,
  uniqueKeys: true,
};

export interface RenderOptions {
  projectFolder: string;
  sources: string[];
  envs: string;
  outDir: string;
}

export interface YakDocument {
  /** The parsed content from YAML */
  yamlDocument:
    | YAML.EmptyStream
    | (
        | YAML.Document.Parsed<YAML.Alias.Parsed, true>
        | YAML.Document.Parsed<YAML.Scalar.Parsed, true>
        | YAML.Document.Parsed<YAML.ParsedNode, true>
        | YAML.Document.Parsed<
            YAML.YAMLMap.Parsed<YAML.ParsedNode, YAML.ParsedNode | null>,
            true
          >
        | YAML.Document.Parsed<YAML.YAMLSeq.Parsed<YAML.ParsedNode>, true>
      );
  /** The file name relative to the input directory */
  source: {
    /** The original raw content of the source file **/
    rawContent: string;
    /** The relative path of the source file **/
    relativePath: string;
    /** The absolute file path */
    fullPath: string;
  };
}

class YAMLFakeValue {
  public path: string;
  public cloneVersion: number;

  constructor(path: string, cloneVersion: number = 0) {
    this.path = path;
    this.cloneVersion = cloneVersion;
  }

  clone() {
    return new YAMLFakeValue(this.path, this.cloneVersion + 1);
  }

  toJSON() {
    return `<YAMLFakeValue path="${this.path}">`;
  }
}

type YAMLValue = YAML.Scalar | YAML.YAMLMap | YAML.YAMLSeq | YAMLFakeValue;
type YAMLNullableValue = YAMLValue | null;

function getYAMLNodeFromYAMLMap(source: YAML.YAMLMap, key: string): YAMLValue {
  if (!(source instanceof YAML.YAMLMap)) {
    throw new Error(`Expected a YAMLMap, got ${source}`);
  }
  for (const item of source.items) {
    const itemAsPair = item as YAML.Pair;
    if (typeof itemAsPair.key === "string") {
      return itemAsPair.value as YAMLValue;
    }
    if (itemAsPair.key instanceof YAML.Scalar && itemAsPair.key.value === key) {
      return itemAsPair.value as YAMLValue;
    }
  }
  throw new Error(`Key ${key} not found in YAMLMap ${source}`);
}

class FakeEnvContext {
  fakeValuesByPath: Map<string, YAMLFakeValue> = new Map();

  addFakeValue(path: string): YAMLFakeValue {
    const fakeValue = new YAMLFakeValue(path);
    this.fakeValuesByPath.set(path, fakeValue);
    return fakeValue;
  }
}

class EnvContext {
  public data: object;

  constructor() {
    this.data = {};
  }

  setEnv(envData: object): void {
    let newValue;
    try {
      newValue = JSON.parse(JSON.stringify(envData));
    } catch (e) {
      throw new Error(`Environment data is not JSON serializable: ${envData}`);
    }
    JSONPath({
      path: "$",
      json: this.data,
      wrap: false,
      callback: (payload) => {
        payload.env = newValue;
      },
    });
  }
}

class LocalContext {
  public data: object = {};

  clone(): LocalContext {
    const newContext = new LocalContext();
    newContext.data = JSON.parse(JSON.stringify(this.data));
    return newContext;
  }
}

// Separate object to keep the oft-cloned object (LocalContext) super light
class ContextOperator {
  private static DISALLOWED_VALUES = new Set(
    // JS reserved words and some special values that could cause issues if used as variable names
    ["__proto__", "constructor", "prototype"],
  );
  private static YAK_RESERVED_VALUES = new Set(["env", "loop"]);

  static get(
    c: LocalContext,
    e: EnvContext | FakeEnvContext,
    path: string,
  ): YAMLValue | undefined {
    let json: object;
    if (path.startsWith("$.env.")) {
      if (e instanceof FakeEnvContext) {
        const fakeValue = e.addFakeValue(path);
        return fakeValue;
      }
      json = e.data;
    } else {
      json = c.data;
    }
    const obj = JSONPath({ path, json, wrap: false });
    if (obj === undefined) {
      return undefined;
    }
    // We need to parse the object back into a YAML node to preserve the structure and types (e.g. distinguishing between strings and numbers), but we also want to attach a comment with the context variable path for debugging purposes. Since YAML.parseAllDocuments returns a Document with a contents property that is the actual node, we can modify the contents node to add our comment.
    const documents = YAML.parseAllDocuments(YAML.stringify(obj), YAML_OPTS);
    if (!Array.isArray(documents) || documents.length !== 1) {
      throw new Error(
        `Converting to YAML and back should always yield exactly one document, got ${documents}`,
      );
    }
    const contents = documents[0].contents;
    if (contents === null) {
      throw new Error(
        `Context variable ${path} is null in EnvContext, this shouldn't happen.`,
      );
    }
    // const commentBefore = `<Context path="${path}">`;
    // contents.commentBefore = contents.commentBefore
    //   ? contents.commentBefore + "\n" + commentBefore
    //   : commentBefore;
    return contents as YAMLValue;
  }

  static setLoop(
    c: LocalContext,
    loopData: { index: number; key: string | number; value: any },
  ): void {
    let newValue;
    try {
      newValue = JSON.parse(JSON.stringify(loopData));
    } catch (e) {
      throw new Error(`Loop data is not JSON serializable: ${loopData}`);
    }
    JSONPath({
      path: "$",
      json: c.data,
      wrap: false,
      callback: (payload) => (payload.loop = newValue),
    });
  }

  static set(c: LocalContext, path: string, value: any): void {
    if (!/^\$\.[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(path)) {
      throw new Error(`Invalid variable path: ${path}`);
    }
    if (this.DISALLOWED_VALUES.has(path)) {
      throw new Error(
        `Variable path ${path} is disallowed for security reasons`,
      );
    }
    if (this.YAK_RESERVED_VALUES.has(path)) {
      throw new Error(
        `Variable path ${path} is reserved by Yak and cannot be used`,
      );
    }
    let newValue;
    try {
      newValue = JSON.parse(JSON.stringify(value));
    } catch (e) {
      throw new Error(
        `Value for path ${path} is not JSON serializable: ${value}`,
      );
    }
    debugger;
    JSONPath({
      path: "$",
      json: c.data,
      wrap: false,
      callback: (payload) => (payload[path.slice(2)] = newValue),
    });
  }
}
abstract class YakNode {
  private static registryBasic: Array<typeof YakNode> = [];
  private static registryDirectives: Record<string, typeof YakNode> = {};

  public source: YAMLValue;
  public sourceRelativePath: string;
  public sourceDocumentIndex: number;
  public localContext: LocalContext;
  public structureParentChain: YakNode[];

  public dependsOn: YakNode[] = [];
  public dependents: YakNode[] = [];

  public dependsOnEvaluated: boolean = false;
  public isRendered: boolean = false;
  public rendered?: YAMLNullableValue = undefined;

  constructor(
    source: YAMLValue,
    sourceRelativePath: string,
    sourceDocumentIndex: number,
    localContext: LocalContext,
    structureParentChain: YakNode[],
  ) {
    this.source = source;
    this.sourceRelativePath = sourceRelativePath;
    this.sourceDocumentIndex = sourceDocumentIndex;
    this.localContext = localContext;
    this.structureParentChain = structureParentChain;
  }

  abstract render(envContext: EnvContext, nodesReadyToRender: YakNode[]): void;
  static register(nodeType: typeof YakNode): void {
    const directiveName = (nodeType as any).directiveName;
    if (directiveName) {
      YakNode.registryDirectives[directiveName] = nodeType;
    } else {
      YakNode.registryBasic.push(nodeType);
    }
  }

  static from(
    source: YAMLValue,
    sourceRelativePath: string,
    sourceDocumentIndex: number,
    localContext: LocalContext,
    structureParentChain: YakNode[],
    nodesReadyToRender: YakNode[],
    fakeEnvContext?: FakeEnvContext,
  ): YakNode {
    if (source instanceof YAML.YAMLMap) {
      const directive = source.items.find(
        (item) =>
          item.key instanceof YAML.Scalar &&
          typeof item.key.value === "string" &&
          item.key.value.startsWith("$!"),
      );
      if (directive) {
        const directiveName = (directive.key as YAML.Scalar).value as string;
        const NodeType = YakNode.registryDirectives[directiveName];
        if (NodeType) {
          return (NodeType as any).from(
            source,
            sourceRelativePath,
            sourceDocumentIndex,
            localContext,
            structureParentChain,
            nodesReadyToRender,
            fakeEnvContext,
          );
        }
        throw new Error(
          `Unsupported directive ${directiveName} in source ${source}`,
        );
      }
    }
    for (const NodeType of YakNode.registryBasic) {
      if ((NodeType as any).is(source)) {
        return (NodeType as any).from(
          source,
          sourceRelativePath,
          sourceDocumentIndex,
          localContext,
          structureParentChain,
          nodesReadyToRender,
          fakeEnvContext,
        );
      }
    }
    throw new Error(`Unsupported YAML node type: ${source} ${typeof source}`);
  }
}

export class YakForDirectiveNode extends YakNode {
  public static directiveName = "$!for";
  public args?: YakNode;
  // /* Peer is only used to build context structure,
  //    it's not actually used in rendering. */
  // public peer?: YakNode;
  public resulting?: YakNode[];
  public fakeResulting?: YakNode;

  render(envContext: EnvContext, nodesReadyToRender: YakNode[]): void {
    if (!this.args) {
      throw new Error(`YakForDirectiveNode missing args`);
    }
    if (!this.args.rendered) {
      throw new Error(`YakForDirectiveNode args not rendered yet`);
    }
    const renderedYAML = this.args.rendered;
    const clonedSource = this.source.clone() as YAML.YAMLMap;
    clonedSource.delete("$!for");
    if (
      !(
        renderedYAML instanceof YAML.YAMLSeq ||
        renderedYAML instanceof YAML.YAMLMap
      )
    ) {
      throw new Error(
        `YakForDirectiveNode args must render to a YAML sequence or map, got ${renderedYAML}`,
      );
    }
    const items = renderedYAML.items;
    const subNodesReadyToRender = [] as YakNode[];
    this.resulting = items.map((item, index) => {
      const loopContext = this.localContext.clone();
      ContextOperator.setLoop(loopContext, {
        index,
        key:
          this.args!.rendered instanceof YAML.YAMLMap
            ? (((item as YAML.Pair).key as YAML.Scalar).value as string)
            : index,
        value:
          this.args!.rendered instanceof YAML.YAMLMap
            ? ((item as YAML.Pair).value as YAMLValue)
            : item,
      });
      return YakNode.from(
        clonedSource,
        this.sourceRelativePath,
        this.sourceDocumentIndex,
        loopContext,
        [...this.structureParentChain, this],
        subNodesReadyToRender,
      );
    });
    while (subNodesReadyToRender.length > 0) {
      subNodesReadyToRender.shift()!.render(envContext, subNodesReadyToRender);
    }
    // Check that the resulting nodes are rendered
    for (const node of this.resulting) {
      if (!node.isRendered) {
        throw new Error(`Node ${node} not rendered after rendering loop`);
      }
    }
    this.rendered = new YAML.YAMLSeq();
    this.rendered.items = this.resulting.map((node) => node.rendered!);
    this.isRendered = true;
    for (const dependent of this.dependents) {
      if (dependent.dependsOn.every((node) => node.isRendered)) {
        nodesReadyToRender.push(dependent);
      }
    }
  }

  static is(source: YAMLValue): boolean {
    if (!(source instanceof YAML.YAMLMap)) {
      return false;
    }
    return source.get("$!for") !== undefined;
  }

  static from(
    source: YAML.YAMLMap,
    sourceRelativePath: string,
    sourceDocumentIndex: number,
    localContext: LocalContext,
    structureParentChain: YakNode[],
    nodesReadyToRender: YakNode[],
    fakeEnvContext?: FakeEnvContext,
  ) {
    const yakNode = new YakForDirectiveNode(
      source,
      sourceRelativePath,
      sourceDocumentIndex,
      localContext,
      structureParentChain,
    );
    const argsSource = getYAMLNodeFromYAMLMap(source, "$!for");
    yakNode.args = YakNode.from(
      argsSource,
      sourceRelativePath,
      sourceDocumentIndex,
      localContext,
      [...structureParentChain, yakNode],
      nodesReadyToRender,
      fakeEnvContext,
    );
    if (fakeEnvContext) {
      const clonedSource = yakNode.source.clone() as YAML.YAMLMap;
      clonedSource.delete("$!for");

      const clonedLocalContext = localContext.clone();
      ContextOperator.setLoop(clonedLocalContext, {
        index: 0,
        key: "!fakeKey",
        value: "!fakeValue",
      });

      yakNode.fakeResulting = YakNode.from(
        clonedSource,
        sourceRelativePath,
        sourceDocumentIndex,
        clonedLocalContext,
        [...structureParentChain, yakNode],
        nodesReadyToRender,
        fakeEnvContext,
      );
    } else {
      yakNode.dependsOn.push(yakNode.args);
      yakNode.args.dependents.push(yakNode);
    }
    return yakNode;
  }
}

export class YakIfDirectiveNode extends YakNode {
  public static directiveName = "$!if";
  public args?: YakNode;
  /* Peer is only used to build context structure,
     it's not actually used in rendering. */
  public peer?: YakNode;
  public resulting?: YakNode | null;
  public fakeResulting?: YakNode;

  render(envContext: EnvContext, nodesReadyToRender: YakNode[]): void {
    if (!this.args) {
      throw new Error(`YakIfDirectiveNode missing args`);
    }
    if (!this.args.rendered) {
      throw new Error(`YakIfDirectiveNode args not rendered yet`);
    }
    const renderedYAML = this.args.rendered;
    if (
      !(
        renderedYAML instanceof YAML.Scalar &&
        typeof renderedYAML.value === "boolean"
      )
    ) {
      throw new Error(
        `YakIfDirectiveNode args must render to a boolean scalar, got ${renderedYAML}`,
      );
    }
    const clonedSource = this.source.clone() as YAML.YAMLMap;
    clonedSource.delete("$!if");
    const subNodesReadyToRender = [] as YakNode[];
    if (!renderedYAML.value) {
      this.resulting = null;
      this.rendered = null;
      this.isRendered = true;
      for (const dependent of this.dependents) {
        if (dependent.dependsOn.every((node) => node.isRendered)) {
          nodesReadyToRender.push(dependent);
        }
      }
      return;
    }
    this.resulting = YakNode.from(
      clonedSource,
      this.sourceRelativePath,
      this.sourceDocumentIndex,
      this.localContext,
      [...this.structureParentChain, this],
      subNodesReadyToRender,
    );
    while (subNodesReadyToRender.length > 0) {
      subNodesReadyToRender.shift()!.render(envContext, subNodesReadyToRender);
    }
    // Check that the resulting nodes are rendered
    if (!this.resulting.isRendered) {
      throw new Error(
        `Node ${this.resulting} not rendered after rendering if condition`,
      );
    }
    this.rendered = this.resulting!.rendered;
    this.isRendered = true;
    for (const dependent of this.dependents) {
      if (dependent.dependsOn.every((node) => node.isRendered)) {
        nodesReadyToRender.push(dependent);
      }
    }
  }

  static is(source: YAMLValue): boolean {
    if (!(source instanceof YAML.YAMLMap)) {
      return false;
    }
    return source.get("$!if") !== undefined;
  }

  static from(
    source: YAML.YAMLMap,
    sourceRelativePath: string,
    sourceDocumentIndex: number,
    localContext: LocalContext,
    structureParentChain: YakNode[],
    nodesReadyToRender: YakNode[],
    fakeEnvContext?: FakeEnvContext,
  ) {
    const yakNode = new YakIfDirectiveNode(
      source,
      sourceRelativePath,
      sourceDocumentIndex,
      localContext,
      structureParentChain,
    );
    const argsSource = getYAMLNodeFromYAMLMap(source, "$!if");
    yakNode.args = YakNode.from(
      argsSource,
      sourceRelativePath,
      sourceDocumentIndex,
      localContext,
      [...structureParentChain, yakNode],
      nodesReadyToRender,
    );
    if (fakeEnvContext) {
      const clonedSource = yakNode.source.clone() as YAML.YAMLMap;
      clonedSource.delete("$!if");

      yakNode.fakeResulting = YakNode.from(
        clonedSource,
        sourceRelativePath,
        sourceDocumentIndex,
        localContext,
        [...structureParentChain, yakNode],
        nodesReadyToRender,
        fakeEnvContext,
      );
    } else {
      yakNode.dependsOn.push(yakNode.args);
      yakNode.args.dependents.push(yakNode);
    }
    return yakNode;
  }
}

export class YakSetDirectiveNode extends YakNode {
  public static directiveName = "$!set";
  public args?: Record<string, YakNode>;
  public resulting?: YakNode;

  render(envContext: EnvContext, nodesReadyToRender: YakNode[]): void {
    const renderedYAMLArgs: Record<string, YAMLNullableValue> = {};
    for (const argName in this.args) {
      if (!this.args[argName].isRendered) {
        throw new Error(`YakSetDirectiveNode arg ${argName} not rendered yet`);
      }
      if (this.args[argName].rendered === undefined) {
        throw new Error(
          `YakSetDirectiveNode arg ${argName} rendered to undefined, this shouldn't happen`,
        );
      }
      renderedYAMLArgs[argName] = this.args[argName].rendered;
    }
    const clonedSource = this.source.clone() as YAML.YAMLMap;
    clonedSource.delete("$!set");
    const newLocalContext = this.localContext.clone();
    for (const argName in renderedYAMLArgs) {
      ContextOperator.set(newLocalContext, argName, renderedYAMLArgs[argName]);
    }
    const subNodesReadyToRender = [] as YakNode[];
    this.resulting = YakNode.from(
      clonedSource,
      this.sourceRelativePath,
      this.sourceDocumentIndex,
      newLocalContext,
      [...this.structureParentChain, this],
      subNodesReadyToRender,
      undefined,
    );
    while (subNodesReadyToRender.length > 0) {
      subNodesReadyToRender.shift()!.render(envContext, subNodesReadyToRender);
    }
    if (!this.resulting.isRendered) {
      throw new Error(
        `Node ${this.resulting} not rendered after rendering set directive`,
      );
    }
    this.rendered = this.resulting.rendered;
    this.isRendered = true;
    for (const dependent of this.dependents) {
      if (dependent.dependsOn.every((node) => node.isRendered)) {
        nodesReadyToRender.push(dependent);
      }
    }
  }

  static is(source: YAMLValue): boolean {
    if (!(source instanceof YAML.YAMLMap)) {
      return false;
    }
    return source.get("$!set") !== undefined;
  }

  static from(
    source: YAML.YAMLMap,
    sourceRelativePath: string,
    sourceDocumentIndex: number,
    localContext: LocalContext,
    structureParentChain: YakNode[],
    nodesReadyToRender: YakNode[],
    fakeEnvContext?: FakeEnvContext,
  ) {
    const yakNode = new YakSetDirectiveNode(
      source,
      sourceRelativePath,
      sourceDocumentIndex,
      localContext,
      structureParentChain,
    );
    const argsSource = getYAMLNodeFromYAMLMap(source, "$!set");
    yakNode.args = {};
    const clonedSource = yakNode.source.clone() as YAML.YAMLMap;
    clonedSource.delete("$!set");
    for (const item of (argsSource as YAML.YAMLMap).items) {
      if (
        !(item.key instanceof YAML.Scalar) ||
        typeof item.key.value !== "string"
      ) {
        throw new Error(
          `$!set arguments must have string scalar keys, got ${item.key}`,
        );
      }
      if (!item.key.value.startsWith("$.")) {
        throw new Error(
          `$!set argument keys must start with "$.", got ${item.key.value}`,
        );
      }
      const childSetNode = YakNode.from(
        item.value as YAMLValue,
        sourceRelativePath,
        sourceDocumentIndex,
        localContext,
        [...structureParentChain, yakNode],
        nodesReadyToRender,
        fakeEnvContext,
      );
      yakNode.dependsOn.push(childSetNode);
      childSetNode.dependents.push(yakNode);
      yakNode.args[item.key.value] = childSetNode;
    }
    return yakNode;
  }
}

const TRANSFORMERS = new Map<
  string,
  (
    args: YAML.ParsedNode | YAML.Scalar | YAML.YAMLMap | YAML.YAMLSeq,
  ) => YAML.ParsedNode | YAML.Scalar | YAML.YAMLMap | YAML.YAMLSeq
>();

TRANSFORMERS.set("$constraint.string", (args) => {
  if (!(args instanceof YAML.Scalar)) {
    throw new Error(
      `$constraint.string transformer expects a scalar argument, got ${args}`,
    );
  }
  if (typeof args.value !== "string") {
    throw new Error(
      `$constraint.string transformer expects a string scalar argument, got ${args.value}`,
    );
  }
  const value = args.value;
  return new YAML.Scalar(`{"type": "string", "pattern": "^${value}$"}`);
});

// By default, a shallow merge
TRANSFORMERS.set("$merge.dict", (args) => {
  if (!(args instanceof YAML.YAMLSeq)) {
    throw new Error(
      `$merge.dict transformer expects a sequence argument, got ${args}`,
    );
  }
  const items = args.items.map((item) => {
    if (!(item instanceof YAML.YAMLMap)) {
      throw new Error(
        `$merge.dict transformer expects sequence items to be maps, got ${item}`,
      );
    }
    return item;
  });
  const result = new YAML.YAMLMap();
  for (const item of items) {
    for (const pair of item.items) {
      let key;
      if (typeof pair.key === "string") {
        key = pair.key;
      } else if (
        pair.key instanceof YAML.Scalar &&
        typeof pair.key.value === "string"
      ) {
        key = pair.key.value;
      } else {
        throw new Error(
          `$merge.dict transformer expects map keys to be scalars, got ${pair.key}`,
        );
      }
      result.set(key, pair.value);
    }
  }
  return result;
});

// By default a shallow merge, and use 'name' as the key to determine which items to merge together.
// We will want to support custom keys and deep merging in the future, but this is a start.
TRANSFORMERS.set("$merge.list", (args) => {
  if (!(args instanceof YAML.YAMLSeq)) {
    throw new Error(
      `$merge.list transformer expects a sequence argument, got ${args}`,
    );
  }
  const items = args.items
    .map((item) => {
      if (item instanceof YAML.YAMLMap) {
        return [item];
      } else if (item instanceof YAML.YAMLSeq) {
        return item.items;
      } else {
        throw new Error(
          `$merge.list transformer expects sequence items to be maps or sequences, got ${item}`,
        );
      }
    })
    .flat(1)
    .map((item) => {
      if (!(item instanceof YAML.YAMLMap)) {
        throw new Error(
          `$merge.list transformer expects items to be maps, got ${item}`,
        );
      }
      return item.clone() as YAML.YAMLMap;
    });
  const resultMap = new Map<string, YAMLValue>();
  for (const item of items) {
    const valueUnderName = getYAMLNodeFromYAMLMap(item, "name");
    if (!(valueUnderName instanceof YAML.Scalar)) {
      throw new Error(
        `$merge.list transformer expects 'name' key to have a scalar value, got ${valueUnderName}`,
      );
    }
    const key = JSON.stringify(valueUnderName.value);
    resultMap.set(key, item);
  }
  const result = new YAML.YAMLSeq();
  result.items = [...resultMap.values()];
  return result;
});

export class YakTransformerNode extends YakNode {
  public transformer?: any;
  public args?: YakNode;

  render(envContext: EnvContext, nodesReadyToRender: YakNode[]): void {
    if (!this.args) {
      throw new Error(`YakTransformerNode missing args`);
    }
    if (!this.args.isRendered) {
      throw new Error(`YakTransformerNode args not rendered yet`);
    }
    const result = this.transformer(this.args.rendered) as YAMLNullableValue;
    this.rendered = result;
    this.isRendered = true;
    for (const dependent of this.dependents) {
      if (dependent.dependsOn.every((node) => node.isRendered)) {
        nodesReadyToRender.push(dependent);
      }
    }
  }

  static is(source: YAMLValue): boolean {
    if (!(source instanceof YAML.YAMLMap)) {
      return false;
    }
    for (const item of source.items) {
      if (
        item.key instanceof YAML.Scalar &&
        typeof item.key.value === "string" &&
        item.key.value.startsWith("$")
      ) {
        return true;
      }
    }
    return false;
  }

  static from(
    source: YAML.YAMLMap,
    sourceRelativePath: string,
    sourceDocumentIndex: number,
    localContext: LocalContext,
    structureParentChain: YakNode[],
    nodesReadyToRender: YakNode[],
    fakeEnvContext?: FakeEnvContext,
  ) {
    const yakNode = new YakTransformerNode(
      source,
      sourceRelativePath,
      sourceDocumentIndex,
      localContext,
      structureParentChain,
    );
    const transformerKeyScalar = source.items.find(
      (item) =>
        item.key instanceof YAML.Scalar &&
        typeof item.key.value === "string" &&
        item.key.value.startsWith("$"),
    )?.key as YAML.Scalar;
    const transformerKey = transformerKeyScalar?.value as string;
    if (!transformerKey) {
      throw new Error(
        `YakTransformerNode source must contain a transformer key starting with $, got ${source}`,
      );
    }
    for (const item of source.items) {
      if (
        !(item.key instanceof YAML.Scalar) ||
        typeof item.key.value !== "string"
      ) {
        throw new Error(
          `YakTransformerNode source keys must be string scalars, got ${item.key}`,
        );
      }
      if (item.key.value === transformerKey) continue;
      if (item.key.value.startsWith("$opt.")) {
        // TODO add opt parsing and handling
        continue;
      }
      throw new Error(
        `YakTransformerNode source keys must start with $ or be opt keys, got ${item.key.value}`,
      );
    }
    const transformer = TRANSFORMERS.get(transformerKey);
    if (!transformer) {
      throw new Error(
        `YakTransformerNode transformer ${transformerKey} not found`,
      );
    }
    yakNode.transformer = transformer;

    const argsSource = getYAMLNodeFromYAMLMap(source, transformerKey);
    yakNode.args = YakNode.from(
      argsSource,
      sourceRelativePath,
      sourceDocumentIndex,
      localContext,
      [...structureParentChain, yakNode],
      nodesReadyToRender,
      fakeEnvContext,
    );
    yakNode.dependsOn.push(yakNode.args);
    yakNode.args.dependents.push(yakNode);
    return yakNode;
  }
}

export class YakStandardContextNode extends YakNode {
  public context?: string;

  // fakeRender(
  //   fakeEnvContext: FakeEnvContext,
  //   nodesReadyToRender: YakNode[],
  // ): void {
  //   const renderedValue = ContextOperator.get(
  //     this.localContext,
  //     fakeEnvContext,
  //     this.context!,
  //   );

  //   if (renderedValue === undefined) {
  //     throw new Error(
  //       `Context variable ${this.context} not matching fake env context necessary`,
  //     );
  //   }

  //   this.rendered = renderedValue;
  //   this.isRendered = true;
  //   for (const dependent of this.dependents) {
  //     if (dependent.dependsOn.every((node) => node.isRendered)) {
  //       nodesReadyToRender.push(dependent);
  //     }
  //   }
  // }

  render(envContext: EnvContext, nodesReadyToRender: YakNode[]): void {
    const renderedValue = ContextOperator.get(
      this.localContext,
      envContext,
      this.context!,
    );
    if (renderedValue === undefined) {
      throw new Error(
        `Context variable ${this.context} not found in env or local context. Env context: ${JSON.stringify(envContext, null, 2)}, Local context: ${JSON.stringify(this.localContext, null, 2)}`,
      );
    }
    this.rendered = renderedValue;
    this.isRendered = true;
    for (const dependent of this.dependents) {
      if (dependent.dependsOn.every((node) => node.isRendered)) {
        nodesReadyToRender.push(dependent);
      }
    }
  }

  static from(
    source: YAML.Scalar,
    sourceRelativePath: string,
    sourceDocumentIndex: number,
    localContext: LocalContext,
    structureParentChain: YakNode[],
    nodesReadyToRender: YakNode[],
    fakeEnvContext?: FakeEnvContext,
  ) {
    const yakNode = new YakStandardContextNode(
      source,
      sourceRelativePath,
      sourceDocumentIndex,
      localContext,
      structureParentChain,
    );
    yakNode.context = source.value as string;
    nodesReadyToRender.push(yakNode);
    if (fakeEnvContext) {
      ContextOperator.get(localContext, fakeEnvContext, yakNode.context);
    }
    return yakNode;
  }

  static is(source: YAMLValue): boolean {
    if (!(source instanceof YAML.Scalar)) {
      return false;
    }
    if (typeof source.value !== "string") {
      return false;
    }
    return (
      source.value.startsWith("$") &&
      !source.value.startsWith("$$") &&
      !source.value.startsWith("$!")
    );
  }
}

export class YakArrayNode extends YakNode {
  public items?: YakNode[];

  render(envContext: EnvContext, nodesReadyToRender: YakNode[]): void {
    this.rendered = new YAML.YAMLSeq();
    for (const item of this.items!) {
      if (!item.isRendered) {
        throw new Error(`YakArrayNode item not rendered yet: ${item}`);
      }
      if (item.rendered === null) {
        continue;
      }
      this.rendered.items.push(item.rendered!);
    }
    this.isRendered = true;
    for (const dependent of this.dependents) {
      if (dependent.dependsOn.every((node) => node.isRendered)) {
        nodesReadyToRender.push(dependent);
      }
    }
  }

  static from(
    source: YAML.YAMLSeq,
    sourceRelativePath: string,
    sourceDocumentIndex: number,
    localContext: LocalContext,
    structureParentChain: YakNode[],
    nodesReadyToRender: YakNode[],
    fakeEnvContext?: FakeEnvContext,
  ) {
    const yakNode = new YakArrayNode(
      source,
      sourceRelativePath,
      sourceDocumentIndex,
      localContext,
      structureParentChain,
    );
    yakNode.items = source.items.map((item) =>
      YakNode.from(
        item as YAMLValue,
        sourceRelativePath,
        sourceDocumentIndex,
        localContext,
        [...structureParentChain, yakNode],
        nodesReadyToRender,
        fakeEnvContext,
      ),
    );
    for (const itemNode of yakNode.items) {
      itemNode.dependents.push(yakNode);
      yakNode.dependsOn.push(itemNode);
    }
    return yakNode;
  }

  static is(source: YAMLValue): boolean {
    return source instanceof YAML.YAMLSeq;
  }
}

export class YakMapNode extends YakNode {
  public entries?: Map<string, YakNode>;

  render(envContext: EnvContext, nodesReadyToRender: YakNode[]): void {
    this.rendered = new YAML.YAMLMap();
    for (const [key, entryNode] of this.entries!) {
      if (!entryNode.isRendered) {
        throw new Error(`YakMapNode entry not rendered yet: ${entryNode}`);
      }
      (this.rendered as YAML.YAMLMap).set(key, entryNode.rendered!);
    }
    this.isRendered = true;
    for (const dependent of this.dependents) {
      if (dependent.dependsOn.every((node) => node.isRendered)) {
        nodesReadyToRender.push(dependent);
      }
    }
  }

  static from(
    source: YAML.YAMLMap,
    sourceRelativePath: string,
    sourceDocumentIndex: number,
    localContext: LocalContext,
    structureParentChain: YakNode[],
    nodesReadyToRender: YakNode[],
    fakeEnvContext?: FakeEnvContext,
  ) {
    const yakNode = new YakMapNode(
      source,
      sourceRelativePath,
      sourceDocumentIndex,
      localContext,
      structureParentChain,
    );
    yakNode.entries = new Map();
    for (const item of source.items) {
      yakNode.entries.set(
        (item.key as YAML.Scalar).value as string,
        YakNode.from(
          item.value as YAMLValue,
          sourceRelativePath,
          sourceDocumentIndex,
          localContext,
          [...structureParentChain, yakNode],
          nodesReadyToRender,
          fakeEnvContext,
        ),
      );
    }
    for (const entryNode of yakNode.entries.values()) {
      entryNode.dependents.push(yakNode);
      yakNode.dependsOn.push(entryNode);
    }
    return yakNode;
  }

  static is(source: YAMLValue): boolean {
    if (!(source instanceof YAML.YAMLMap)) {
      return false;
    }
    for (const item of source.items) {
      if (
        !(item.key instanceof YAML.Scalar) ||
        typeof item.key.value !== "string"
      ) {
        throw new Error(
          `YakMapNode source keys must be string scalars, got ${item.key}`,
        );
      }
    }
    return true;
  }
}

export class YakScalarNode extends YakNode {
  public value?: YAML.Scalar;

  render(envContext: EnvContext, nodesReadyToRender: YakNode[]): void {
    this.rendered = this.source.clone() as YAML.Scalar;
    this.isRendered = true;
    for (const dependent of this.dependents) {
      if (dependent.dependsOn.every((node) => node.isRendered)) {
        nodesReadyToRender.push(dependent);
      }
    }
  }

  static from(
    source: YAML.Scalar,
    sourceRelativePath: string,
    sourceDocumentIndex: number,
    localContext: LocalContext,
    structureParentChain: YakNode[],
    nodesReadyToRender: YakNode[],
    fakeEnvContext?: FakeEnvContext,
  ) {
    const yakNode = new YakScalarNode(
      source,
      sourceRelativePath,
      sourceDocumentIndex,
      localContext,
      structureParentChain,
    );
    nodesReadyToRender.push(yakNode);
    return yakNode;
  }

  static is(source: YAMLValue): boolean {
    return source instanceof YAML.Scalar;
  }
}

async function loadInput(
  inputPaths: string[],
): Promise<Map<string, YAML.YAMLMap>> {
  const results: Map<string, YAML.YAMLMap> = new Map();
  for (const inputPath of inputPaths) {
    const files = await readdir(inputPath, { withFileTypes: true });

    const filePromises = files.map(async (file) => {
      const relativePath = file.name;
      const fullPath = path.join(inputPath, file.name);
      if (file.isFile() && file.name.endsWith(".yaml")) {
        const rawContent = await readFile(fullPath, "utf-8");
        const documents = YAML.parseAllDocuments(rawContent, YAML_OPTS);
        if (Array.isArray(documents) && documents.length > 0) {
          for (let i = 0; i < documents.length; i++) {
            const doc = documents[i];
            const key = {
              relativePath,
              index: i,
            };
            if (!(doc instanceof YAML.Document)) {
              continue;
            }
            if (!(doc.contents instanceof YAML.YAMLMap)) {
              throw new Error(
                `Expected document contents to be a map in ${relativePath}, got ${doc?.contents}`,
              );
            }
            const contents = doc.contents;
            results.set(JSON.stringify(key), contents);
          }
        }
      }
    });

    await Promise.all(filePromises);
  }

  return results;
}

async function loadEnvsInput(
  envFolderPath: string,
): Promise<Map<string, YAML.YAMLMap>> {
  const results = new Map<string, YAML.YAMLMap>();

  const files = await readdir(envFolderPath, { withFileTypes: true });

  const filePromises = files.map(async (file) => {
    const relativePath = file.name;
    const fullPath = path.join(envFolderPath, file.name);
    if (file.isFile() && file.name.endsWith(".yaml")) {
      const rawContent = await readFile(fullPath, "utf-8");
      const documents = YAML.parseAllDocuments(rawContent, YAML_OPTS);
      if (!Array.isArray(documents) || documents.length !== 1) {
        throw new Error(
          `Expected env file ${relativePath} to contain exactly one YAML document, got ${documents}`,
        );
      }
      // extract the env name from the file name, e.g. "some/path/dev.yaml" → "dev"
      const envName = path.parse(file.name).name;
      if (
        documents[0].contents &&
        !(documents[0].contents instanceof YAML.YAMLMap)
      ) {
        throw new Error(
          `Expected env file ${relativePath} to contain a YAML map, got ${documents[0].contents}`,
        );
      }
      const contents = documents[0].contents || new YAML.YAMLMap();
      results.set(envName, contents);
    }
  });

  await Promise.all(filePromises);

  return results;
}

// The order does matter here
YakNode.register(YakForDirectiveNode);
YakNode.register(YakIfDirectiveNode);
YakNode.register(YakSetDirectiveNode);
YakNode.register(YakTransformerNode);
YakNode.register(YakStandardContextNode);
YakNode.register(YakMapNode);
YakNode.register(YakArrayNode);
YakNode.register(YakScalarNode);

function fakeRender(rawDocs: Map<string, YAML.YAMLMap>) {
  const nodesReadyToRender: YakNode[] = [];
  const topNodes = new Set<YakNode>();
  const fakeEnvContext = new FakeEnvContext();

  for (const [key, rawManifest] of rawDocs) {
    if (!(rawManifest instanceof YAML.YAMLMap)) {
      throw new Error(
        `Expected rawManifest to be a YAMLMap, got ${rawManifest}`,
      );
    }
    const keyObj = JSON.parse(key);
    const sourceRelativePath = keyObj.relativePath;
    const sourceDocumentIndex = keyObj.index;
    const localContext = new LocalContext();

    const yakNode = YakNode.from(
      rawManifest,
      sourceRelativePath,
      sourceDocumentIndex,
      localContext,
      [],
      nodesReadyToRender,
      fakeEnvContext,
    );
    topNodes.add(yakNode);
  }

  console.log(topNodes);
  console.log(fakeEnvContext);
}

function render(env: EnvContext, rawDocs: Map<string, YAML.YAMLMap>) {
  const nodesReadyToRender: YakNode[] = [];
  const topNodes = new Set<YakNode>();

  for (const [key, rawManifest] of rawDocs) {
    if (!(rawManifest instanceof YAML.YAMLMap)) {
      throw new Error(
        `Expected rawManifest to be a YAMLMap, got ${rawManifest}`,
      );
    }
    const keyObj = JSON.parse(key);
    const sourceRelativePath = keyObj.relativePath;
    const sourceDocumentIndex = keyObj.index;
    const localContext = new LocalContext();

    const yakNode = YakNode.from(
      rawManifest,
      sourceRelativePath,
      sourceDocumentIndex,
      localContext,
      [],
      nodesReadyToRender,
    );
    topNodes.add(yakNode);
  }
  // console.log("Top nodes", topNodes);
  // console.log(
  //   "Starting rendering loop with nodesReadyToRender:",
  //   nodesReadyToRender,
  // );
  while (nodesReadyToRender.length > 0) {
    const node = nodesReadyToRender.shift()!;
    node.render(env, nodesReadyToRender);
  }
  for (const topNode of topNodes) {
    console.log(YAML.stringify(topNode.rendered, { collectionStyle: "block" }));
  }
}

export async function renderPipeline(opts: RenderOptions) {
  // console.log("Rendering with options:", opts);
  // 1. Load YAML
  const rawDocs = await loadInput(
    opts.sources.map((source) => path.join(opts.projectFolder, source)),
  );
  //   // 2. Parse → AST
  // const structuralAst = parseToStructuralAst(rawDocs);

  const envs = await loadEnvsInput(path.join(opts.projectFolder, opts.envs));
  // console.log(envs.get("dev"));

  fakeRender(rawDocs);

  const devEnvContext = new EnvContext();
  devEnvContext.setEnv(envs.get("dev")!);

  render(devEnvContext, rawDocs);
}
