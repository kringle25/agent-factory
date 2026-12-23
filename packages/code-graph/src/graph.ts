/** graph.json as graphify writes it; only the fields used here. */

export interface GraphNode {
  id: string;
  /** `name()` for what can be called, `.name()` for a method, else the plain name. */
  label?: string;
  source_file?: string;
  /** `L12` */
  source_location?: string;
}

export interface GraphLink {
  source: string;
  target: string;
  relation: string;
  source_file?: string;
  source_location?: string;
  [key: string]: unknown;
}

export interface Graph {
  nodes: GraphNode[];
  links: GraphLink[];
  [key: string]: unknown;
}

/** Something at the top of a file, or a member of a class there as `.name`. */
export interface CodeSymbol {
  path: string;
  name: string;
}

/** What was exported and is gone or different, and the files that are no valid code any more. */
export interface Changed {
  symbols: CodeSymbol[];
  broken: string[];
}

/** How graphify is asked for one symbol, and how it is written for a person. */
export const idOf = ({ path, name }: CodeSymbol): string => `${path}::${name}`;

/** The nodes of each file. */
export function byFile(graph: Graph): Map<string, GraphNode[]> {
  const files = new Map<string, GraphNode[]>();
  for (const n of graph.nodes) {
    if (!n.source_file) continue;
    const nodes = files.get(n.source_file);
    if (nodes) nodes.push(n);
    else files.set(n.source_file, [n]);
  }
  return files;
}

export const isScript = (path: string): boolean => /\.[cm]?[jt]sx?$/.test(path);
/** What says where an import leads. */
export const isConfig = (path: string): boolean =>
  /(?:^|\/)(?:package|[jt]sconfig[^/]*)\.json$/.test(path);
