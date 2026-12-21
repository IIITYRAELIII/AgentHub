// Keep line positions anchored to one old Git blob, even when the same
// text occurs more than once. Zero-length ranges mark insertions only.
export async function retainedLineRanges(git, before, after, context = 0) {
  if (before === after) return [];
  const patch = await git(["-c", "diff.algorithm=myers", "diff", "--no-ext-diff", "--no-textconv",
    "--no-renames", "--no-color", "--no-indent-heuristic", `--unified=${context}`, "--inter-hunk-context=0",
    before, after], { rawOutput: true });
  const ranges = [...String(patch).matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gmu)]
    .map(([, oldStart, oldCount = "1", newStart, newCount = "1"]) => ({
      oldStart: Number(oldStart) - Number(oldCount !== "0"), oldCount: Number(oldCount),
      newStart: Number(newStart) - Number(newCount !== "0"), newCount: Number(newCount),
    }));
  return ranges.length && Buffer.from(String(patch)).equals(Buffer.from(patch)) ? ranges : null;
}
