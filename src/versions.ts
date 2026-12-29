type Version = [number, number, number];

/** A half-open range [lo, hi). Version constraints (Composer, npm, PEP 440) parse to sets of these. */
type Range = {
  lo: Version;

  /** undefined: no upper bound. */
  hi?: Version;
};

const cmp = (a: Version, b: Version) =>
  a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const ZERO: Version = [0, 0, 0];
const ALL: Range[] = [{ lo: ZERO }];

/**
 * One term's ranges. Composer, PEP 440 and Go pad a partial version with zeros (">8.4" is
 * >8.4.0); npm reads it as its whole line (">8.4" is >=8.5.0, "~8.4" is <8.5).
 */
function term(text: string, npm: boolean): Range[] {
  if (/^[*xX]$/.test(text)) return ALL;
  const m = text.match(
    /^(\^|~=?|>=|<=|>|<|={1,3}|!=)?v?(\d+)(?:\.(\d+|[*xX]))?(?:\.(\d+|[*xX]))?(?:\.\d+)*(?:[-+@a-zA-Z].*)?$/,
  );
  if (!m) return [];
  const [, op = "", ...given] = m;
  const parts = given.filter((p) => p !== undefined);
  const [x, y, z] = [0, 1, 2].map((i) => Number(parts[i] ?? 0)) as Version;
  const v: Version = [x, y, z];
  // The first version past v, at v's precision for npm.
  const next: Version =
    !npm || parts.length === 3
      ? [x, y, z + 1]
      : parts.length === 2
        ? [x, y + 1, 0]
        : [x + 1, 0, 0];
  const wild = parts.findIndex((p) => /^[*xX]$/.test(p));
  if (wild > 0) {
    // 8.* or 8.4.*: everything under the given prefix.
    const range =
      wild === 1
        ? { lo: [x, 0, 0] as Version, hi: [x + 1, 0, 0] as Version }
        : { lo: [x, y, 0] as Version, hi: [x, y + 1, 0] as Version };
    return op === "!="
      ? [{ lo: ZERO, hi: range.lo }, { lo: range.hi }]
      : [range];
  }
  switch (op) {
    case "^": {
      const hi: Version =
        x > 0 || parts.length === 1
          ? [x + 1, 0, 0]
          : y > 0 || parts.length === 2
            ? [0, y + 1, 0]
            : [0, 0, z + 1];
      return [{ lo: v, hi }];
    }
    case "~":
    case "~=":
      return [
        {
          lo: v,
          hi: (npm ? parts.length > 1 : parts.length === 3)
            ? [x, y + 1, 0]
            : [x + 1, 0, 0],
        },
      ];
    case ">=":
      return [{ lo: v }];
    case ">":
      return [{ lo: next }];
    case "<":
      return [{ lo: ZERO, hi: v }];
    case "<=":
      return [{ lo: ZERO, hi: next }];
    case "!=":
      return [{ lo: ZERO, hi: v }, { lo: next }];
    default:
      return [{ lo: v, hi: next }];
  }
}

/** "A - B": from A (zero-padded) to B, all of B's line when B is partial ("8.2 - 8.4" includes 8.4.9). */
function hyphen(from: string, to: string, npm: boolean): Range[] {
  const [lo] = term(from, npm);
  const parts = to.replace(/^v/, "").split(".").map(Number);
  if (!lo || parts.some(Number.isNaN)) return [];
  const [x, y = 0, z = 0] = parts;
  const hi: Version =
    parts.length === 1
      ? [x + 1, 0, 0]
      : parts.length === 2
        ? [x, y + 1, 0]
        : [x, y, z + 1];
  return [{ lo: lo.lo, hi }];
}

function intersect(a: Range[], b: Range[]): Range[] {
  return a.flatMap((r) =>
    b.flatMap((s) => {
      const lo = cmp(r.lo, s.lo) >= 0 ? r.lo : s.lo;
      const hi = !r.hi
        ? s.hi
        : !s.hi
          ? r.hi
          : cmp(r.hi, s.hi) <= 0
            ? r.hi
            : s.hi;
      return hi && cmp(lo, hi) >= 0 ? [] : [{ lo, hi }];
    }),
  );
}

/**
 * "||" or "|" between alternatives; spaces or commas between ANDed terms. A blank alternative
 * allows anything, as npm and pip read it; anything unparseable allows nothing.
 */
function parse(constraint: string, npm: boolean): Range[] {
  return constraint.split(/\|\|?/).flatMap((alt) => {
    const tokens = alt
      .replace(/(\^|~=?|[<>!]=?|={1,3})\s+/g, "$1")
      .trim()
      .split(/\s*,\s*|\s+/)
      .filter(Boolean);
    if (!tokens.length) return ALL;
    let ranges = ALL;
    for (let i = 0; i < tokens.length; i++) {
      const isHyphen = tokens[i + 1] === "-" && tokens[i + 2] !== undefined;
      ranges = intersect(
        ranges,
        isHyphen ? hyphen(tokens[i], tokens[i + 2], npm) : term(tokens[i], npm),
      );
      if (isHyphen) i += 2;
    }
    return ranges;
  });
}

/** Whether some release of an x.y line (or a bare x line) satisfies the constraint. */
export function allows(
  constraint: string,
  line: string,
  dialect?: "npm",
): boolean {
  const [x, y] = line.split(".").map(Number);
  const range: Range =
    y === undefined
      ? { lo: [x, 0, 0], hi: [x + 1, 0, 0] }
      : { lo: [x, y, 0], hi: [x, y + 1, 0] };
  return intersect(parse(constraint, dialect === "npm"), [range]).length > 0;
}
