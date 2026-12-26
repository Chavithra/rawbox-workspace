/** ` "label"` after a step index in a diagnostic, or nothing when the step has no label. */
export function quotedLabel(label: string | undefined): string {
  return label ? ` "${label}"` : '';
}
