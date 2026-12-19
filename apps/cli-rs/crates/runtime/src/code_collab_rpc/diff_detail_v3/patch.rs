//! Pure bounded Myers unified-diff segment builder for Code Collab v3 Diff Details.
//!
//! Every emitted [`RawPatchSegment`] is a self-contained unified-diff hunk with its own
//! `@@ -oldStart,oldCount +newStart,newCount @@\n` header, accurate 1-based line coordinates,
//! and lossless `\ No newline at end of file\n` markers.

use lody_app::CODE_COLLAB_V3_MAX_READ_RAW_BYTES;

use super::{
    PATCH_MAX_EDIT_DISTANCE, PATCH_MAX_INPUT_BYTES, PATCH_MAX_LINES, PATCH_SEGMENT_TARGET_BYTES,
};

pub(super) struct RawPatchSegment {
    pub(super) bytes: Vec<u8>,
    pub(super) old_start_line: u32,
    pub(super) old_line_count: u32,
    pub(super) new_start_line: u32,
    pub(super) new_line_count: u32,
    pub(super) skipped_lines: u32,
    pub(super) continued: bool,
}

pub(super) enum PatchBuildOutcome {
    NotChanged,
    Deferred,
    TooLarge,
    Segments(Vec<RawPatchSegment>),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DiffOp {
    Equal(usize, usize),
    Delete(usize),
    Insert(usize),
}

fn split_lines_keep_eol(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut lines = Vec::new();
    let mut start = 0usize;
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\n' {
            lines.push(&text[start..=i]);
            start = i + 1;
        } else if bytes[i] == b'\r' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                lines.push(&text[start..=i + 1]);
                i += 1;
                start = i + 1;
            } else {
                lines.push(&text[start..=i]);
                start = i + 1;
            }
        }
        i += 1;
    }
    if start < text.len() {
        lines.push(&text[start..]);
    }
    lines
}

/// Bounded Myers O((N+M)*D) line diff. Returns `None` when edit distance exceeds `max_d`.
fn bounded_myers_diff(old: &[&str], new: &[&str], max_d: usize) -> Option<Vec<DiffOp>> {
    let n = old.len();
    let m = new.len();
    if n == 0 && m == 0 {
        return Some(Vec::new());
    }
    let max_d = max_d.min(n + m);
    let offset = max_d as isize;
    let mut v = vec![0isize; 2 * max_d + 1];
    let mut trace: Vec<Vec<isize>> = Vec::new();

    let mut found_d = None;
    'outer: for d in 0..=max_d {
        trace.push(v.clone());
        let d_i = d as isize;
        let mut k = -d_i;
        while k <= d_i {
            let idx = (k + offset) as usize;
            let mut x = if d == 0 {
                0
            } else if k == -d_i || (k != d_i && v[idx - 1] < v[idx + 1]) {
                v[idx + 1]
            } else {
                v[idx - 1] + 1
            };
            let mut y = x - k;
            while (x as usize) < n && (y as usize) < m && old[x as usize] == new[y as usize] {
                x += 1;
                y += 1;
            }
            v[idx] = x;
            if (x as usize) >= n && (y as usize) >= m {
                found_d = Some(d);
                break 'outer;
            }
            k += 2;
        }
    }

    let d_final = found_d?;
    let mut ops = Vec::new();
    let mut x = n as isize;
    let mut y = m as isize;

    for d in (1..=d_final).rev() {
        let v_prev = &trace[d];
        let d_i = d as isize;
        let k = x - y;
        let prev_k = if k == -d_i
            || (k != d_i && v_prev[(k - 1 + offset) as usize] < v_prev[(k + 1 + offset) as usize])
        {
            k + 1
        } else {
            k - 1
        };
        let prev_x = v_prev[(prev_k + offset) as usize];
        let prev_y = prev_x - prev_k;

        while x > prev_x && y > prev_y {
            x -= 1;
            y -= 1;
            ops.push(DiffOp::Equal(x as usize, y as usize));
        }
        if x == prev_x {
            y -= 1;
            ops.push(DiffOp::Insert(y as usize));
        } else {
            x -= 1;
            ops.push(DiffOp::Delete(x as usize));
        }
    }
    while x > 0 && y > 0 {
        x -= 1;
        y -= 1;
        ops.push(DiffOp::Equal(x as usize, y as usize));
    }
    ops.reverse();
    Some(ops)
}

struct HunkSegmentBuilder {
    first_in_hunk: bool,
    cur_old_anchor: u32,
    cur_new_anchor: u32,
    seg_old_start: Option<u32>,
    seg_new_start: Option<u32>,
    seg_old_count: u32,
    seg_new_count: u32,
    seg_body: Vec<u8>,
}

impl HunkSegmentBuilder {
    fn new(cur_old_anchor: u32, cur_new_anchor: u32) -> Self {
        Self {
            first_in_hunk: true,
            cur_old_anchor,
            cur_new_anchor,
            seg_old_start: None,
            seg_new_start: None,
            seg_old_count: 0,
            seg_new_count: 0,
            seg_body: Vec::new(),
        }
    }

    fn flush(
        &mut self,
        segments: &mut Vec<RawPatchSegment>,
        prev_old_end: &mut u32,
        continued: bool,
    ) {
        if self.seg_body.is_empty() {
            return;
        }
        let old_s = self.seg_old_start.unwrap_or(if self.seg_old_count == 0 {
            self.cur_old_anchor.saturating_sub(1)
        } else {
            1
        });
        let new_s = self.seg_new_start.unwrap_or(if self.seg_new_count == 0 {
            self.cur_new_anchor.saturating_sub(1)
        } else {
            1
        });
        let skipped = if self.first_in_hunk && self.seg_old_count > 0 {
            old_s.saturating_sub(1).saturating_sub(*prev_old_end)
        } else {
            0
        };
        if self.seg_old_count > 0 {
            *prev_old_end = old_s.saturating_sub(1).saturating_add(self.seg_old_count);
            self.cur_old_anchor = *prev_old_end + 1;
        }
        if self.seg_new_count > 0 {
            self.cur_new_anchor = new_s.saturating_add(self.seg_new_count);
        }
        let header = format!(
            "@@ -{old_s},{} +{new_s},{} @@\n",
            self.seg_old_count, self.seg_new_count
        );
        let mut full = Vec::with_capacity(header.len() + self.seg_body.len());
        full.extend_from_slice(header.as_bytes());
        full.extend_from_slice(&self.seg_body);
        segments.push(RawPatchSegment {
            bytes: full,
            old_start_line: old_s,
            old_line_count: self.seg_old_count,
            new_start_line: new_s,
            new_line_count: self.seg_new_count,
            skipped_lines: skipped,
            continued,
        });
        self.first_in_hunk = false;
        self.seg_old_start = None;
        self.seg_new_start = None;
        self.seg_old_count = 0;
        self.seg_new_count = 0;
        self.seg_body.clear();
    }
}

pub(super) fn build_patch_segments(
    old_text: Option<&str>,
    new_text: Option<&str>,
) -> PatchBuildOutcome {
    let old_str = old_text.unwrap_or("");
    let new_str = new_text.unwrap_or("");
    if old_text.is_some() && new_text.is_some() && old_str == new_str {
        return PatchBuildOutcome::NotChanged;
    }
    if old_str.len().saturating_add(new_str.len()) > PATCH_MAX_INPUT_BYTES {
        return PatchBuildOutcome::Deferred;
    }
    let old_lines = split_lines_keep_eol(old_str);
    let new_lines = split_lines_keep_eol(new_str);
    if old_lines.len() > PATCH_MAX_LINES || new_lines.len() > PATCH_MAX_LINES {
        return PatchBuildOutcome::Deferred;
    }

    // Trim common prefix and suffix before running Myers.
    let prefix = old_lines
        .iter()
        .zip(new_lines.iter())
        .take_while(|(a, b)| a == b)
        .count();
    let old_rem = &old_lines[prefix..];
    let new_rem = &new_lines[prefix..];
    let suffix = old_rem
        .iter()
        .rev()
        .zip(new_rem.iter().rev())
        .take_while(|(a, b)| a == b)
        .count();

    let mid_old = &old_rem[..old_rem.len() - suffix];
    let mid_new = &new_rem[..new_rem.len() - suffix];

    let Some(mid_ops) = bounded_myers_diff(mid_old, mid_new, PATCH_MAX_EDIT_DISTANCE) else {
        return PatchBuildOutcome::Deferred;
    };

    let mut ops = Vec::with_capacity(prefix + mid_ops.len() + suffix);
    for i in 0..prefix {
        ops.push(DiffOp::Equal(i, i));
    }
    for op in mid_ops {
        ops.push(match op {
            DiffOp::Equal(a, b) => DiffOp::Equal(a + prefix, b + prefix),
            DiffOp::Delete(a) => DiffOp::Delete(a + prefix),
            DiffOp::Insert(b) => DiffOp::Insert(b + prefix),
        });
    }
    let old_suf_start = old_lines.len() - suffix;
    let new_suf_start = new_lines.len() - suffix;
    for i in 0..suffix {
        ops.push(DiffOp::Equal(old_suf_start + i, new_suf_start + i));
    }

    // Group non-equal ops into hunks with 3 lines of context.
    const CONTEXT: usize = 3;
    let change_indices: Vec<usize> = ops
        .iter()
        .enumerate()
        .filter_map(|(idx, op)| (!matches!(op, DiffOp::Equal(_, _))).then_some(idx))
        .collect();
    if change_indices.is_empty() {
        // Pure addition or deletion of an empty file has no line hunks, but IS a change.
        if old_text.is_some() != new_text.is_some() {
            return PatchBuildOutcome::Segments(Vec::new());
        }
        return PatchBuildOutcome::NotChanged;
    }

    let mut hunk_ranges: Vec<(usize, usize)> = Vec::new();
    let mut start = change_indices[0].saturating_sub(CONTEXT);
    let mut end = (change_indices[0] + CONTEXT + 1).min(ops.len());
    for &idx in &change_indices[1..] {
        let next_start = idx.saturating_sub(CONTEXT);
        let next_end = (idx + CONTEXT + 1).min(ops.len());
        if next_start <= end {
            end = next_end;
        } else {
            hunk_ranges.push((start, end));
            start = next_start;
            end = next_end;
        }
    }
    hunk_ranges.push((start, end));

    let mut segments = Vec::new();
    let mut prev_old_end = 0u32;
    const HEADER_RESERVE: usize = 64;
    let max_body = PATCH_SEGMENT_TARGET_BYTES.saturating_sub(HEADER_RESERVE);

    for (h_start, h_end) in hunk_ranges {
        let slice = &ops[h_start..h_end];
        let cur_old_anchor = slice
            .iter()
            .find_map(|op| match *op {
                DiffOp::Equal(oi, _) | DiffOp::Delete(oi) => Some(oi as u32 + 1),
                DiffOp::Insert(_) => None,
            })
            .unwrap_or(0);
        let cur_new_anchor = slice
            .iter()
            .find_map(|op| match *op {
                DiffOp::Equal(_, ni) | DiffOp::Insert(ni) => Some(ni as u32 + 1),
                DiffOp::Delete(_) => None,
            })
            .unwrap_or(0);

        let mut builder = HunkSegmentBuilder::new(cur_old_anchor, cur_new_anchor);

        for &op in slice {
            let rendered = match op {
                DiffOp::Equal(oi, _) => format_patch_line(' ', old_lines[oi]),
                DiffOp::Delete(oi) => format_patch_line('-', old_lines[oi]),
                DiffOp::Insert(ni) => format_patch_line('+', new_lines[ni]),
            };
            let line_bytes = rendered.as_bytes();
            if line_bytes.len().saturating_add(HEADER_RESERVE) > CODE_COLLAB_V3_MAX_READ_RAW_BYTES {
                return PatchBuildOutcome::TooLarge;
            }
            if !builder.seg_body.is_empty() && builder.seg_body.len() + line_bytes.len() > max_body
            {
                builder.flush(&mut segments, &mut prev_old_end, true);
            }
            match op {
                DiffOp::Equal(oi, ni) => {
                    builder.seg_old_start.get_or_insert(oi as u32 + 1);
                    builder.seg_new_start.get_or_insert(ni as u32 + 1);
                    builder.seg_old_count += 1;
                    builder.seg_new_count += 1;
                }
                DiffOp::Delete(oi) => {
                    builder.seg_old_start.get_or_insert(oi as u32 + 1);
                    builder.seg_old_count += 1;
                }
                DiffOp::Insert(ni) => {
                    builder.seg_new_start.get_or_insert(ni as u32 + 1);
                    builder.seg_new_count += 1;
                }
            }
            builder.seg_body.extend_from_slice(line_bytes);
        }

        builder.flush(&mut segments, &mut prev_old_end, false);
    }

    PatchBuildOutcome::Segments(segments)
}

fn format_patch_line(prefix: char, raw_line: &str) -> String {
    let mut out = String::with_capacity(raw_line.len() + 32);
    out.push(prefix);
    out.push_str(raw_line);
    if !raw_line.ends_with('\n') && !raw_line.ends_with('\r') {
        out.push_str("\n\\ No newline at end of file\n");
    }
    out
}
