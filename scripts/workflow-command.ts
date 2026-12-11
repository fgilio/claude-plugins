/** Escapes a message, so "%" and line breaks reach the run as written. */
function escapeData(value: string): string {
  return value
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
}

/** Escapes a property such as a file path, where ":" and "," separate too. */
function escapeProperty(value: string): string {
  return escapeData(value).replaceAll(":", "%3A").replaceAll(",", "%2C");
}

/**
 * Formats a GitHub workflow command that attaches a message to a file, and
 * to its line when it has one. The message starts with the location, so it
 * still reads as one line outside Actions.
 */
export function fileAnnotation(
  level: "error" | "warning",
  { path, line, message }: { path: string; line?: number; message: string },
): string {
  const properties =
    line === undefined
      ? `file=${escapeProperty(path)}`
      : `file=${escapeProperty(path)},line=${line}`;
  const location = line === undefined ? path : `${path}:${line}`;

  return `::${level} ${properties}::${escapeData(`${location} ${message}`)}`;
}
