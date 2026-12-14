export function fuzzyMatch(query: string, text: string): number | null {
  const q = query.trim().toLowerCase();
  if (q.length === 0) return 0;
  const t = text.toLowerCase();

  const idx = t.indexOf(q);
  if (idx === 0) return 1000 - text.length;
  if (idx > 0) return 600 - idx;

  let qi = 0;
  let score = 0;
  let prevMatch = -2;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      if (prevMatch === ti - 1) score += 8;
      score += Math.max(0, 12 - ti);
      prevMatch = ti;
      qi++;
    }
  }
  if (qi < q.length) return null;
  return score;
}
