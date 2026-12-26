import YAML from 'yaml';

// ---------------------------------------------------------------------------
// Annotated YAML emission
//
// The generators emit YAML rather than JSON for one reason: these documents
// exist to be read and edited by humans and agents, and JSON cannot carry a
// comment.
// A comment-free YAML file would satisfy the letter of that decision and none
// of its purpose, so everything scaffolded here is annotated — including the
// shapes an author is least likely to guess (a `storage.keys` entry's
// `strategy:`, the long form of a binding, the control-flow asymmetry), which are emitted
// commented-out where the real document has no use for them.
//
// The `yaml` Document API is used instead of string templating so that every
// dynamic value (workspace names, specifiers, paths) is quoted by the
// serializer rather than by hand.
// ---------------------------------------------------------------------------

/** Where a comment attaches, and what it says. */
export interface YamlAnnotation {
  /**
   * Path to the map entry or sequence item the annotation decorates, e.g.
   * `['storage', 'seed']` or `['steps', 0]`.
   */
  path: readonly (string | number)[];
  /** Comment block placed above the entry. One `#` line per source line. */
  before?: string;
  /** Trailing comment on the value's own line. */
  inline?: string;
  /** Blank line before the entry. Defaults to true whenever `before` is set. */
  spaceBefore?: boolean;
  /** Force double quotes, for values that read as noise unquoted. */
  quote?: boolean;
}

/**
 * Turns plain text into the form `yaml` expects for a comment: the library
 * prefixes each line with `#`, so a leading space is added here to get
 * `# text` rather than `#text`.
 *
 * A blank line becomes a lone space rather than nothing, because the library
 * leaves genuinely empty lines unprefixed — a paragraph break would otherwise
 * split one comment into two blocks with a bare blank line between them.
 */
function toCommentText(text: string): string {
  return text
    .split('\n')
    .map((line) => (line.length > 0 ? ` ${line}` : ' '))
    .join('\n');
}

/** The node carrying an entry's leading comment, and the one carrying its inline comment. */
interface AnnotationTargets {
  before: YAML.Node;
  inline: YAML.Node;
}

/**
 * Locates the nodes an annotation applies to.
 *
 * For a map entry the leading comment belongs on the **key** — a comment set on
 * the value is emitted after `key:` — while an inline comment belongs on the
 * value. For a sequence item both are the item itself.
 */
function annotationTargets(
  doc: YAML.Document,
  nodePath: readonly (string | number)[],
): AnnotationTargets {
  const parentPath = nodePath.slice(0, -1);
  const last = nodePath[nodePath.length - 1];
  const parent =
    parentPath.length === 0 ? doc.contents : doc.getIn(parentPath, true);

  if (!YAML.isCollection(parent)) {
    throw new Error(`No collection at "${parentPath.join('.')}" to annotate.`);
  }

  if (typeof last === 'number') {
    const item = parent.items[last];
    if (!YAML.isNode(item)) {
      throw new Error(`No sequence item at "${nodePath.join('.')}" to annotate.`);
    }
    return { before: item, inline: item };
  }

  const pair = (parent.items as unknown[]).find(
    (candidate) =>
      YAML.isPair(candidate) &&
      (YAML.isScalar(candidate.key) ? candidate.key.value : candidate.key) === last,
  );
  if (!YAML.isPair(pair) || !YAML.isNode(pair.key) || !YAML.isNode(pair.value)) {
    throw new Error(`No map entry at "${nodePath.join('.')}" to annotate.`);
  }
  return { before: pair.key, inline: pair.value };
}

/**
 * Serializes `data` to YAML with a header comment and per-entry annotations.
 *
 * @param data - The document contents, already in its final shape.
 * @param header - Comment block placed at the very top of the file.
 * @param annotationList - Comments to attach to individual entries.
 * @returns The YAML text, ready to write.
 */
export function renderAnnotatedYaml(
  data: unknown,
  header: string,
  annotationList: readonly YamlAnnotation[] = [],
): string {
  const doc = new YAML.Document(data);
  doc.commentBefore = toCommentText(header);

  for (const annotation of annotationList) {
    const targets = annotationTargets(doc, annotation.path);

    if (annotation.before !== undefined) {
      targets.before.commentBefore = toCommentText(annotation.before);
      if (annotation.spaceBefore !== false) {
        targets.before.spaceBefore = true;
      }
    }
    if (annotation.inline !== undefined) {
      targets.inline.comment = ` ${annotation.inline}`;
    }
    if (annotation.quote && YAML.isScalar(targets.inline)) {
      targets.inline.type = YAML.Scalar.QUOTE_DOUBLE;
    }
  }

  // `lineWidth: 0` disables folding: a wrapped comment or specifier is harder
  // to read and to diff than a long line.
  return doc.toString({ lineWidth: 0 });
}

// ---------------------------------------------------------------------------
// Shared document building blocks
// ---------------------------------------------------------------------------

/** The plugin every scaffolded workspace starts from. */
export const DEFAULT_PLUGIN_PACKAGE = '@rawbox/rawbox-plugin-default';

/**
 * Registry range for the default plugin, written into every scaffolded
 * workflow. Must match the published version of the lockstep `@rawbox/*` set.
 *
 * From `0.1.0` a caret behaves the way one reads it — `^0.1.0` is
 * `>=0.1.0 <0.2.0`, so a patch release is picked up without editing every
 * scaffolded document. That was not true while the set was on `0.0.x`, where a
 * caret admits one exact version (`^0.0.1` is `>=0.0.1 <0.0.2`) and every
 * release therefore stranded every document written against the previous one.
 */
export const DEFAULT_PLUGIN_RANGE = '^0.1.0';

/**
 * `storage.defaultStrategy` for a scaffolded workflow.
 *
 * 1900 keeps a scaffolded workflow's writes on shared LMDB leaf pages. The
 * cutoff is `keyBytes + valueSizeMax ≤ 2013` (rawbox-store/README.md, "Key and
 * Value Sizes"), so this leaves ≈113 bytes for the key —
 * enough even for the `fifo:<key>:data:<n>` a queue derives from an author key
 * of ~95 characters.
 */
export const DEFAULT_STORAGE_STRATEGY = {
  name: 'lmdb-kv',
  valueSizeMax: 1900,
} as const;
