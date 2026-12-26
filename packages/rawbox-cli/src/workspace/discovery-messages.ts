import type { WorkspaceDiscovery } from '@rawbox/runner';

function bulletList(itemList: readonly string[]): string {
  return itemList.map((item) => `  - ${item}`).join('\n');
}

/** Several candidate documents in one directory; `purpose` completes "Pass the one to … against". */
export function describeAmbiguousWorkspace(
  discovery: Extract<WorkspaceDiscovery, { kind: 'ambiguous' }>,
  purpose: string,
): string {
  return (
    `Several workspace documents were found in one directory:\n` +
    `${bulletList(discovery.ambiguousList)}\n` +
    `Pass the one to ${purpose} against explicitly: --workspace <file>`
  );
}

/** Every directory discovery looked in, then any it could not read. */
export function describeSearchedDirectories(
  discovery: Extract<WorkspaceDiscovery, { kind: 'not-found' }>,
): string {
  return (
    bulletList(discovery.searchedList) +
    (discovery.unreadableList.length > 0
      ? `\nCould not read:\n${bulletList(discovery.unreadableList)}`
      : '')
  );
}
