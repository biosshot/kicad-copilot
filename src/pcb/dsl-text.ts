const COMMENT_OR_STRING = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g;
const ROUTING_CALL = /\b(?:runAll|drc)\s*\(/;

/** Removes JS comments and blanks string literals so only executable code remains. */
export function stripCommentsAndStrings(code: string) {
    return code.replace(COMMENT_OR_STRING, match => (match.startsWith('/') ? ' ' : '""'));
}

/** True when DSL code calls routing-only functions (runAll / drc) outside comments and strings. */
export function looksLikeRoutingDsl(code: string) {
    return ROUTING_CALL.test(stripCommentsAndStrings(code));
}

type Diagnostic = { code: string; severity: string; message: string };

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Merge diagnostics that differ only by a known component designator into one entry listing the parts.
 * Messages without a known designator, or whose other text differs, are left untouched.
 */
export function collapseDiagnostics<T extends Diagnostic>(items: T[], designators: Iterable<string>): Array<T | Diagnostic> {
    const known = [...new Set([...designators].filter(Boolean))].sort((a, b) => b.length - a.length);
    if (!known.length) return [...items];
    const designatorPattern = new RegExp(`(?<![A-Za-z0-9_.-])(?:${known.map(escapeRegExp).join('|')})(?![A-Za-z0-9_.-])`);
    const groups = new Map<string, T[]>();
    items.forEach((item, index) => {
        const designator = item.message.match(designatorPattern)?.[0];
        const key = designator
            ? [item.code, item.severity, item.message.replace(new RegExp(designatorPattern.source, 'g'), '<ref>')].join('\n')
            : `\u0000single:${index}`;
        groups.set(key, [...(groups.get(key) ?? []), item]);
    });
    return [...groups.values()].map(group => {
        const [first] = group;
        if (group.length === 1) return first;
        const refs = group.slice(1).map(item => item.message.match(designatorPattern)?.[0]);
        const suffix = refs.every(Boolean)
            ? `Also reported for: ${refs.join(', ')}.`
            : `Reported ${group.length} times.`;
        return { ...first, message: `${first.message} ${suffix}` };
    });
}
