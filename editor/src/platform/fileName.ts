/** "medusa.pes" -> "pes"; "" when the name has no extension. */
export function extensionOf(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/** Adds ".ext" when the chosen path has no extension, or a different one (e.g. "medusa" -> "medusa.pes"). */
export function withExtension(path: string, ext: string): string {
  if (!ext) return path;
  return extensionOf(path) === ext ? path : `${path}.${ext}`;
}
