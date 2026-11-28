// A fast line diff that produces makefun-diff 1.0.0's patch, byte for byte.
//
// The patch format (makefun-diff/1):
//   A first line "makefun-diff/1 old=<N> new=<M> hunks=<H> deleted=<D> inserted=<I>",
//   then for each hunk a line "@ <os> <ol> <ns> <nl>" and one line per covered line:
//   "=" kept, "-" deleted, "+" inserted. A text is cut into lines after every "\n"
//   (the only separator; a "\r" belongs to its line) and a trailing line without a
//   "\n" is a line too; such a line is written with a newline and followed by a "%"
//   line. Identical texts produce the first line alone.
//
// The edit script: trim the longest common prefix of the two line lists, then the
// longest common suffix of what remains. Between them, run Myers's greedy
// furthest-reaching search: for edit counts d = 0, 1, 2, ... keep on every diagonal
// k = x - y the furthest x a path of d edits reaches, where a step extends the
// (d-1)-path on diagonal k-1 by deleting one old line or the (d-1)-path on
// diagonal k+1 by inserting one new line; the candidate reaching further into the
// old text wins, and on a tie the deletion wins. A step never passes either text's
// end, no edge diagonal is pruned, and after each step the path follows every line
// equal in both texts as far as it goes (a "snake"). The first path to reach both
// ends is the script.
//
// The hunks: each maximal run of changes between kept lines lists its deletions
// before its insertions and is shown with up to 3 kept lines on either side; two
// runs at most 6 kept lines apart share one hunk, with every kept line between
// them shown.
//
// Speed, relative to a direct object-per-path implementation of the same search:
// lines are interned to integer ids once (a Map from line text to id), so every
// comparison in the search is an integer comparison; the search keeps its V rows
// in Int32Arrays, one snapshot row per edit count, and the winning path is
// recovered afterwards by walking the snapshots back, re-deriving at each level
// the same choice the forward pass made; the patch text is assembled by pushing
// string pieces into one array and joining once, so no per-line string is built.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

// The search's V rows, kept in a module-level pool: row d (2d + 1 slots) is
// allocated once and reused by every later search in the process. A row's
// slots are all rewritten before any of them is read (the forward pass writes
// every slot of a row before the row becomes the previous row, and the walk
// back reads only slots the forward pass wrote), so reuse changes no result.
const rowPool = [];
function pooledRow(d) {
  let row = rowPool[d];
  if (row === undefined) {
    row = new Int32Array(2 * d + 1);
    rowPool[d] = row;
  }
  return row;
}

// ---------------------------------------------------------------------------
// Line splitting and interning
// ---------------------------------------------------------------------------

// Cut a text into its lines per the format's rule. Returns the raw pieces of
// text.split('\n'), the number of lines they make, and whether the last line
// has no newline. Every line except possibly the last is piece + '\n'; when the
// text ends with '\n' (or is empty) the final empty piece is not a line.
function splitText(text) {
  const parts = text.split('\n');
  let n = parts.length;
  let bare = false;
  if (parts[n - 1] === '') {
    n -= 1;
  } else {
    bare = true;
  }
  return { parts, n, bare };
}

// Give every line of one text an integer id from a map shared by both texts, so
// equal lines (same code units, newline or its absence included) share an id and
// different lines never do. Only the last line of a text can lack its newline,
// so its id is the odd twin of its piece's id; every other line takes the even
// twin. (A line with a newline can never equal one without: the former's text
// ends in '\n', the latter contains none.)
function internLines(split, map) {
  const { parts, n, bare } = split;
  const ids = new Int32Array(n);
  let lastPiece = null;
  let lastId = 0;
  for (let i = 0; i < n; i++) {
    const piece = parts[i];
    let id;
    if (piece === lastPiece) {
      id = lastId;
    } else {
      id = map.get(piece);
      if (id === undefined) {
        id = map.size;
        map.set(piece, id);
      }
      lastPiece = piece;
      lastId = id;
    }
    ids[i] = bare && i === n - 1 ? id * 2 + 1 : id * 2;
  }
  return ids;
}

// ---------------------------------------------------------------------------
// Myers's search over the middle slices
// ---------------------------------------------------------------------------

// The edit segments of A[a0..a1) into B[b0..b1) (interned line ids), as two
// parallel arrays: kinds (KEEP/DELETE/INSERT) and counts, in order, with
// neighbouring segments of a kind merged. The slices share neither a common
// first nor a common last line (the caller trimmed both), except when one of
// them is empty.
function middleSegments(A, a0, a1, B, b0, b1) {
  const aLen = a1 - a0;
  const bLen = b1 - b0;
  if (aLen === 0) {
    return bLen === 0
      ? { kinds: [], counts: [] }
      : { kinds: [INSERT], counts: [bLen] };
  }
  if (bLen === 0) return { kinds: [DELETE], counts: [aLen] };
  // Views on the two middles, so the search indexes them from 0.
  const Av = A.subarray(a0, a1);
  const Bv = B.subarray(b0, b1);

  // Forward pass. trace[d] is the row for edit count d: an Int32Array whose
  // slot k + d holds, for diagonal k, the number of old lines a path of d edits
  // consumes at its furthest reach (after its snake), or -1 when no path of d
  // edits reaches that diagonal. In the loop below a row is indexed by
  // i = k + d, stepping by 2; the previous row's slot for diagonal k - 1 is
  // then i - 2 and for diagonal k + 1 is i itself.
  const trace = [];
  let x = 0;
  let y = 0;
  while (x < aLen && y < bLen && Av[x] === Bv[y]) {
    x++;
    y++;
  }
  const row0 = pooledRow(0);
  row0[0] = x;
  trace.push(row0);

  let foundD = -1;
  let foundK = 0;
  if (x >= aLen && y >= bLen) {
    foundD = 0;
  } else {
    const kend = aLen - bLen;
    let prev = row0;
    for (let d = 1; d <= aLen + bLen; d++) {
      const cur = pooledRow(d);
      const twoD = 2 * d;
      // Every diagonal takes the further of its two predecessors' reaches —
      // the deletion's (the path on diagonal k - 1, one more old line) or the
      // insertion's (diagonal k + 1, the same old-line count) — and the
      // deletion wins a tie: the insertion replaces the reach only when it is
      // strictly further. A predecessor that is -1, or whose step would leave
      // the middle (deletion at aLen, insertion at bLen), cannot be taken.
      // Left edge (k = -d): insertion only, from prev slot 0.
      {
        const ap = prev[0];
        let reach = -1;
        if (ap !== -1 && ap + d - 1 < bLen) reach = ap;
        if (reach !== -1) {
          const limit = bLen - d < aLen ? bLen - d : aLen;
          while (reach < limit && Av[reach] === Bv[reach + d]) reach++;
          cur[0] = reach;
          if (reach === aLen && -d === kend) { foundD = d; foundK = -d; }
        } else cur[0] = -1;
      }
      if (foundD === -1) {
        // The interior diagonals split at kend = aLen - bLen, the only
        // diagonal that can reach both ends: below it a reach is bounded by
        // bLen + k (so it can never equal aLen, and no end check is needed),
        // above it by aLen (so reach - k stays below bLen, likewise). Only
        // the kend diagonal itself, when this level holds it, can finish.
        const iK = kend + d;
        const loEnd = iK < twoD ? iK : twoD;
        let i = 2;
        let k = 2 - d;
        for (; i + 2 < loEnd; i += 4, k += 4) {
          const rpA = prev[i - 2];
          const apA = prev[i];
          let reachA = -1;
          if (rpA !== -1 && rpA < aLen) reachA = rpA + 1;
          if (apA !== -1 && apA > reachA && apA - k - 1 < bLen) reachA = apA;
          const rpB = prev[i];
          const apB = prev[i + 2];
          let reachB = -1;
          if (rpB !== -1 && rpB < aLen) reachB = rpB + 1;
          if (apB !== -1 && apB > reachB && apB - k - 3 < bLen) reachB = apB;
          if (reachA === -1) cur[i] = -1;
          else {
            const limitA = bLen + k;
            while (reachA < limitA && Av[reachA] === Bv[reachA - k]) reachA++;
            cur[i] = reachA;
          }
          if (reachB === -1) cur[i + 2] = -1;
          else {
            const limitB = bLen + k + 2;
            while (reachB < limitB && Av[reachB] === Bv[reachB - k - 2]) reachB++;
            cur[i + 2] = reachB;
          }
        }
        for (; i < loEnd; i += 2, k += 2) {
          const rp = prev[i - 2];
          const ap = prev[i];
          let reach = -1;
          if (rp !== -1 && rp < aLen) reach = rp + 1;
          if (ap !== -1 && ap > reach && ap - k - 1 < bLen) reach = ap;
          if (reach === -1) { cur[i] = -1; continue; }
          const limit = bLen + k;
          while (reach < limit && Av[reach] === Bv[reach - k]) reach++;
          cur[i] = reach;
        }
        if (i === iK && i < twoD) {
          const rp = prev[i - 2];
          const ap = prev[i];
          let reach = -1;
          if (rp !== -1 && rp < aLen) reach = rp + 1;
          if (ap !== -1 && ap > reach && ap - k - 1 < bLen) reach = ap;
          if (reach === -1) cur[i] = -1;
          else {
            const limit = aLen;
            while (reach < limit && Av[reach] === Bv[reach - k]) reach++;
            cur[i] = reach;
            if (reach === aLen) { foundD = d; foundK = k; }
          }
          i += 2;
          k += 2;
        }
        if (foundD === -1) {
          for (; i + 2 < twoD; i += 4, k += 4) {
            const rpA = prev[i - 2];
            const apA = prev[i];
            let reachA = -1;
            if (rpA !== -1 && rpA < aLen) reachA = rpA + 1;
            if (apA !== -1 && apA > reachA && apA - k - 1 < bLen) reachA = apA;
            const rpB = prev[i];
            const apB = prev[i + 2];
            let reachB = -1;
            if (rpB !== -1 && rpB < aLen) reachB = rpB + 1;
            if (apB !== -1 && apB > reachB && apB - k - 3 < bLen) reachB = apB;
            if (reachA === -1) cur[i] = -1;
            else {
              while (reachA < aLen && Av[reachA] === Bv[reachA - k]) reachA++;
              cur[i] = reachA;
            }
            if (reachB === -1) cur[i + 2] = -1;
            else {
              while (reachB < aLen && Av[reachB] === Bv[reachB - k - 2]) reachB++;
              cur[i + 2] = reachB;
            }
          }
          for (; i < twoD; i += 2, k += 2) {
            const rp = prev[i - 2];
            const ap = prev[i];
            let reach = -1;
            if (rp !== -1 && rp < aLen) reach = rp + 1;
            if (ap !== -1 && ap > reach && ap - k - 1 < bLen) reach = ap;
            if (reach === -1) { cur[i] = -1; continue; }
            while (reach < aLen && Av[reach] === Bv[reach - k]) reach++;
            cur[i] = reach;
          }
        }
      }
      if (foundD === -1) {
        // Right edge (k = d): deletion only, from prev slot 2d - 2.
        const rp = prev[twoD - 2];
        let reach = -1;
        if (rp !== -1 && rp < aLen) reach = rp + 1;
        if (reach !== -1) {
          const limit = bLen + d < aLen ? bLen + d : aLen;
          while (reach < limit && Av[reach] === Bv[reach - d]) reach++;
          cur[twoD] = reach;
          if (reach === aLen && d === kend) { foundD = d; foundK = d; }
        } else cur[twoD] = -1;
      }
      trace.push(cur);
      if (foundD !== -1) break;
      prev = cur;
    }
  }
  if (foundD === -1) throw new Error('diff: the search ended without reaching both ends');

  // Walk the snapshots back from the winning path's end, collecting segments in
  // reverse: at each level, the snake that followed the level's single edit,
  // then the edit itself (a deletion steps to diagonal k-1 of the row before,
  // an insertion to k+1). The choice at each level is re-derived from the
  // previous row with the forward pass's own rule, so the walk retraces the
  // exact path the forward pass took.
  const revKinds = [];
  const revCounts = [];
  let d = foundD;
  let k = foundK;
  while (d > 0) {
    const prev = trace[d - 1];
    const endX = trace[d][k + d];
    const rp = k > -d ? prev[k - 1 + (d - 1)] : -1;
    const ap = k < d ? prev[k + 1 + (d - 1)] : -1;
    const canDelete = rp !== -1 && rp < aLen;
    const canInsert = ap !== -1 && ap - (k + 1) < bLen;
    if (canDelete && (!canInsert || rp + 1 >= ap)) {
      revKinds.push(KEEP, DELETE);
      revCounts.push(endX - (rp + 1), 1);
      k -= 1;
    } else {
      revKinds.push(KEEP, INSERT);
      revCounts.push(endX - ap, 1);
      k += 1;
    }
    d -= 1;
  }
  revKinds.push(KEEP);
  revCounts.push(trace[0][0]);

  // Reverse into forward order, dropping empty segments and merging neighbours
  // of a kind (two edits of a kind separated by an empty snake are one run).
  const kinds = [];
  const counts = [];
  for (let i = revKinds.length - 1; i >= 0; i--) {
    const count = revCounts[i];
    if (count === 0) continue;
    const kind = revKinds[i];
    if (kinds.length > 0 && kinds[kinds.length - 1] === kind) {
      counts[counts.length - 1] += count;
    } else {
      kinds.push(kind);
      counts.push(count);
    }
  }
  return { kinds, counts };
}

// ---------------------------------------------------------------------------
// The patch
// ---------------------------------------------------------------------------

/** makefun-diff 1.0.0's patch of input.old into input.new. */
export function run(input) {
  if (
    input === null ||
    typeof input !== 'object' ||
    typeof input.old !== 'string' ||
    typeof input.new !== 'string'
  ) {
    throw new TypeError('diff: the input is { old, new }, two strings');
  }
  const oldSplit = splitText(input.old);
  const newSplit = splitText(input.new);
  const n = oldSplit.n;
  const m = newSplit.n;
  const map = new Map();
  const a = internLines(oldSplit, map);
  const b = internLines(newSplit, map);

  // The common prefix, then the common suffix of the lines left.
  let prefix = 0;
  const minNM = n < m ? n : m;
  while (prefix < minNM && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    a[n - 1 - suffix] === b[m - 1 - suffix]
  ) {
    suffix++;
  }

  const mid = middleSegments(a, prefix, n - suffix, b, prefix, m - suffix);

  // Walk the segments (prefix keep, middle, suffix keep) and gather the change
  // runs: maximal stretches of deletions and insertions between kept lines,
  // each recorded by the old and new line it starts at and its two counts.
  const chOld = [];
  const chNew = [];
  const chDel = [];
  const chIns = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  let cur = -1;
  const take = (kind, count) => {
    if (count === 0) return;
    if (kind === KEEP) {
      o += count;
      p += count;
      return;
    }
    if (cur < 0 || chOld[cur] + chDel[cur] !== o || chNew[cur] + chIns[cur] !== p) {
      chOld.push(o);
      chNew.push(p);
      chDel.push(0);
      chIns.push(0);
      cur = chOld.length - 1;
    }
    if (kind === DELETE) {
      chDel[cur] += count;
      o += count;
      deleted += count;
    } else {
      chIns[cur] += count;
      p += count;
      inserted += count;
    }
  };
  take(KEEP, prefix);
  for (let i = 0; i < mid.kinds.length; i++) take(mid.kinds[i], mid.counts[i]);
  take(KEEP, suffix);

  // Group the change runs into hunks: runs at most 2 * CONTEXT kept lines
  // apart share a hunk. hunks holds [first, last] change indexes.
  const hunks = [];
  for (let i = 0; i < chOld.length; i++) {
    const h = hunks[hunks.length - 1];
    if (h !== undefined && chOld[i] - (chOld[h[1]] + chDel[h[1]]) <= 2 * CONTEXT) {
      h[1] = i;
    } else {
      hunks.push([i, i]);
    }
  }

  // Write the patch. Line pieces go into one array joined at the end; a line
  // is pushed as its op, its text piece and its newline, and a text's bare last
  // line (the only line that can lack a newline) takes the "%" line after it.
  const oldParts = oldSplit.parts;
  const newParts = newSplit.parts;
  const oldLast = n - 1;
  const newLast = m - 1;
  const oldBare = oldSplit.bare;
  const newBare = newSplit.bare;
  const out = [
    `${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`,
  ];
  const pushOld = (op, idx) => {
    if (idx === oldLast && oldBare) out.push(op, oldParts[idx], '\n%\n');
    else out.push(op, oldParts[idx], '\n');
  };
  const pushNew = (op, idx) => {
    if (idx === newLast && newBare) out.push(op, newParts[idx], '\n%\n');
    else out.push(op, newParts[idx], '\n');
  };
  for (const [firstIdx, lastIdx] of hunks) {
    const firstOld = chOld[firstIdx];
    const lastOldEnd = chOld[lastIdx] + chDel[lastIdx];
    const oldStart = Math.max(0, firstOld - CONTEXT);
    const newStart = chNew[firstIdx] - (firstOld - oldStart);
    const after = Math.min(CONTEXT, n - lastOldEnd);
    const oldEnd = lastOldEnd + after;
    const newEnd = chNew[lastIdx] + chIns[lastIdx] + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = firstIdx; ci <= lastIdx; ci++) {
      const co = chOld[ci];
      while (at < co) pushOld('=', at++);
      for (let i = 0; i < chDel[ci]; i++) pushOld('-', co + i);
      for (let i = 0; i < chIns[ci]; i++) pushNew('+', chNew[ci] + i);
      at = co + chDel[ci];
    }
    while (at < oldEnd) pushOld('=', at++);
  }
  return out.join('');
}
