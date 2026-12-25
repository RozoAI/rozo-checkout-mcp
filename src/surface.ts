/** The tool surface as GET /version and surface.snapshot.json give it: names, capability classes, schema digests. */
import { TOOL_CAPABILITIES, type Capability } from './server';
import { sha256Hex } from './sha256';

/** JSON with sorted object keys and no whitespace. Arrays keep their order. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

export interface SurfaceTool {
  name: string;
  capabilities: readonly Capability[];
  inputSchemaSha256: string;
}

/** `tools` is the result of tools/list. */
export function toolSurface(tools: { name: string; inputSchema: unknown }[]): SurfaceTool[] {
  return tools.map(({ name, inputSchema }) => ({
    name,
    capabilities: TOOL_CAPABILITIES[name] ?? [],
    inputSchemaSha256: sha256Hex(canonicalJson(inputSchema)),
  }));
}
