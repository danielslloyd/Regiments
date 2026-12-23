// Formation planning. Pure geometry: given units and a drawn line (or a single
// destination), work out where each unit — and each soldier — should stand.
// Roles are the historically sensible ones: infantry hold the front, artillery
// sits behind the centre, cavalry guards the flanks.

import { WORLD_W, WORLD_H, isWaterAt } from './terrain.js';

const ARTY_DEPTH = 58;          // gun line's distance behind the front
const FLANK_CLEARANCE = 12;     // gap between a line's end and its flank guard
const UNIT_GAP = 8;             // gap between neighbouring units in a block
const ROW_DEPTH = 26;           // distance between rows of a block
const BLOCK_FILES = 4;          // most units abreast in a block
const MAX_RANKS = 3;            // shortest a unit's line may be squeezed to

const clampPt = p => ({
    x: Math.max(6, Math.min(WORLD_W - 6, p.x)),
    y: Math.max(6, Math.min(WORLD_H - 6, p.y))
});
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const lerp = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

// --- Polylines ---------------------------------------------------------------

export function polylineLength(pts) {
    let len = 0;
    for (let i = 1; i < pts.length; i++) len += dist(pts[i - 1], pts[i]);
    return len;
}

export function pointAt(pts, s) {
    for (let i = 1; i < pts.length; i++) {
        const d = dist(pts[i - 1], pts[i]);
        if (s <= d && d > 0) return lerp(pts[i - 1], pts[i], Math.max(0, s / d));
        s -= d;
    }
    return { ...pts[pts.length - 1] };
}

function slice(pts, from, to) {
    const out = [pointAt(pts, from)];
    let s = 0;
    for (let i = 1; i < pts.length; i++) {
        s += dist(pts[i - 1], pts[i]);
        if (s > from + 0.01 && s < to - 0.01) out.push(pts[i]);
    }
    out.push(pointAt(pts, to));
    return out;
}

// Even out a raw cursor trail: resample, then lightly smooth away hand jitter
// while keeping the drawn shape.
function tidyLine(raw) {
    const len = polylineLength(raw);
    if (raw.length < 3 || len < 12) return raw.map(p => ({ ...p }));
    const n = Math.ceil(len / 6);
    let pts = [];
    for (let i = 0; i <= n; i++) pts.push(pointAt(raw, (i / n) * len));
    for (let pass = 0; pass < 2; pass++) {
        pts = pts.map((p, i) => (i === 0 || i === pts.length - 1) ? p : {
            x: (pts[i - 1].x + 2 * p.x + pts[i + 1].x) / 4,
            y: (pts[i - 1].y + 2 * p.y + pts[i + 1].y) / 4
        });
    }
    return pts;
}

// Normal of the direction a->b; `side` (+1/-1) picks which of the two.
function normal(a, b, side) {
    const d = dist(a, b) || 1;
    return { x: -(b.y - a.y) / d * side, y: (b.x - a.x) / d * side };
}

// --- Soldier spacing -----------------------------------------------------------

export const closeSpacing = stats => stats.dotR * 2.6;

// Width of a unit in its ordinary two-rank (one-rank for guns) line.
function naturalWidth(c) {
    return Math.ceil(c.men / (c.type === 'artillery' ? 1 : 2)) * closeSpacing(c.stats);
}

// World positions for `count` soldiers covering a unit's stretch of a held
// line. They thin out to cover all of it, up to the type's maximum spacing; if
// it's too short for one rank the rest form up behind.
export function lineSlots(line, count, stats, map) {
    const { pts, side } = line;
    const len = polylineLength(pts);
    const tight = closeSpacing(stats);
    const ranks = Math.max(1, Math.ceil(count / Math.max(1, Math.floor(len / tight + 1e-6))));
    const perRank = Math.ceil(count / ranks);
    const gap = Math.min(stats.maxSpacing, len / perRank);
    const slots = [];
    for (let i = 0; i < count; i++) {
        const rank = Math.floor(i / perRank);
        const rankLen = Math.min(perRank, count - rank * perRank);
        const s = len / 2 + (i % perRank - (rankLen - 1) / 2) * gap;
        const p = pointAt(pts, s);
        const n = normal(pointAt(pts, Math.max(0, s - 12)), pointAt(pts, Math.min(len, s + 12)), side);
        let slot = { x: p.x - n.x * rank * tight, y: p.y - n.y * rank * tight };
        // Where the line crosses water, stand on the nearest bank instead.
        if (map && isWaterAt(map, slot.x, slot.y)) {
            for (let k = 1; k <= 12; k++) {
                const shift = (k % 2 ? -1 : 1) * Math.ceil(k / 2) * 6;
                const alt = { x: slot.x + n.x * shift, y: slot.y + n.y * shift };
                if (!isWaterAt(map, alt.x, alt.y)) { slot = alt; break; }
            }
        }
        slots.push(clampPt(slot));
    }
    return slots;
}

// --- Dividing a line between units ---------------------------------------------

// Give each unit its own adjacent stretch of the line, sized by how much ground
// it can cover. If the line outruns everyone at maximum spacing, the leftover
// becomes equal gaps between units. Returns [{ c, x, y, facing, line }].
export function splitLine(units, pts, side) {
    if (!units.length) return [];
    const len = polylineLength(pts);
    const a = pts[0], b = pts[pts.length - 1];
    const along = c => (c.x - a.x) * (b.x - a.x) + (c.y - a.y) * (b.y - a.y);
    const sorted = [...units].sort((p, q) => along(p) - along(q));
    const reach = sorted.map(c => c.men * c.stats.maxSpacing);
    const total = reach.reduce((s, v) => s + v, 0);
    const scale = Math.min(1, len / total);
    const spare = Math.max(0, len - total);
    const gap = sorted.length > 1 ? spare / (sorted.length - 1) : 0;
    let s = sorted.length > 1 ? 0 : spare / 2;
    return sorted.map((c, i) => {
        const width = reach[i] * scale;
        const seg = slice(pts, s, s + width);
        const mid = pointAt(pts, s + width / 2);
        s += width + gap;
        const n = normal(seg[0], seg[seg.length - 1], side);
        return { c, x: mid.x, y: mid.y, facing: Math.atan2(n.y, n.x), line: { pts: seg, side } };
    });
}

// --- Holding a drawn line --------------------------------------------------------

// Plan a mixed force along `raw` (world points as drawn), facing `enemy`.
export function planHoldLine(units, raw, enemy) {
    if (!units.length || raw.length < 2) return [];
    let pts = tidyLine(raw);
    let cavalry = units.filter(c => c.type === 'cavalry');
    let artillery = units.filter(c => c.type === 'artillery');
    let front = units.filter(c => c.type === 'infantry');
    // Somebody has to stand on the line: failing infantry, cavalry, then guns.
    if (!front.length) {
        if (cavalry.length) { front = cavalry; cavalry = []; }
        else { front = artillery; artillery = []; }
    }

    // Too short to hold everyone: use a straight line just long enough.
    const minLen = front.reduce((s, c) => s + Math.ceil(c.men / MAX_RANKS) * closeSpacing(c.stats), 0);
    if (polylineLength(pts) < minLen) {
        const a = pts[0], b = pts[pts.length - 1], mid = lerp(a, b, 0.5);
        const d = dist(a, b);
        const u = d > 1 ? { x: (b.x - a.x) / d, y: (b.y - a.y) / d } : { x: 0, y: 1 };
        pts = [-1, 1].map(k => ({ x: mid.x + u.x * k * minLen / 2, y: mid.y + u.y * k * minLen / 2 }));
    }

    const len = polylineLength(pts);
    const first = pts[0], last = pts[pts.length - 1];
    const centroid = {
        x: pts.reduce((s, p) => s + p.x, 0) / pts.length,
        y: pts.reduce((s, p) => s + p.y, 0) / pts.length
    };
    const isRing = dist(first, last) < len * 0.2;
    let side = 1;
    if (isRing) {
        // A closed perimeter faces outward.
        let area = 0;
        pts.forEach((p, i) => { const q = pts[(i + 1) % pts.length]; area += p.x * q.y - q.x * p.y; });
        side = area > 0 ? -1 : 1;
    } else {
        const n = normal(first, last, 1);
        if (n.x * (enemy.x - centroid.x) + n.y * (enemy.y - centroid.y) < 0) side = -1;
    }

    const plan = splitLine(front, pts, side);

    // Cavalry alternate between the ends, continuing the line outward.
    const nextOffset = [FLANK_CLEARANCE, FLANK_CLEARANCE];
    cavalry.forEach((c, i) => {
        const e = i % 2;
        const end = e ? last : first;
        const inner = pointAt(pts, e ? Math.max(0, len - 40) : Math.min(len, 40));
        const d = dist(end, inner) || 1;
        const width = naturalWidth(c);
        const off = nextOffset[e] + width / 2;
        nextOffset[e] += width + UNIT_GAP;
        const n = e ? normal(inner, end, side) : normal(end, inner, side);
        plan.push({
            c, line: null, facing: Math.atan2(n.y, n.x),
            x: end.x + (end.x - inner.x) / d * off,
            y: end.y + (end.y - inner.y) / d * off
        });
    });

    // Guns share a straight line behind the rearmost part of the centre (or in
    // the middle of a perimeter).
    if (artillery.length) {
        const n = isRing
            ? (() => { const d = dist(enemy, centroid) || 1; return { x: (enemy.x - centroid.x) / d, y: (enemy.y - centroid.y) / d }; })()
            : normal(first, last, side);
        const need = artillery.reduce((s, c) => s + c.men * closeSpacing(c.stats) + UNIT_GAP, 0);
        const most = artillery.reduce((s, c) => s + c.men * c.stats.maxSpacing, 0);
        const width = Math.max(need, Math.min(most, len * (isRing ? 0.2 : 0.6)));
        let base = centroid;
        if (!isRing) {
            const mid = pointAt(pts, len / 2);
            let rear = 0;
            for (const p of pts) {
                const fwd = (p.x - mid.x) * n.x + (p.y - mid.y) * n.y;
                const lat = Math.abs((p.x - mid.x) * n.y - (p.y - mid.y) * n.x);
                if (lat < width / 2) rear = Math.min(rear, fwd);
            }
            base = { x: mid.x + n.x * (rear - ARTY_DEPTH), y: mid.y + n.y * (rear - ARTY_DEPTH) };
        }
        const gunLine = [-1, 1].map(k => ({ x: base.x + n.y * k * width / 2, y: base.y - n.x * k * width / 2 }));
        plan.push(...splitLine(artillery, gunLine, 1));
    }
    return plan.map(o => ({ ...o, ...clampPt(o) }));
}

// --- Sending units to one spot -----------------------------------------------------

// Plan a combined-arms block centred on `dest`: infantry abreast in front, guns
// behind the centre, cavalry on the flanks, all turned to `facing`. `others`
// are footprints ({x, y}) of friendly units already bound for the area, which
// the block steps around.
export function planBlock(units, dest, facing, others = []) {
    const f = { x: Math.cos(facing), y: Math.sin(facing) };
    const cells = [];               // { c, lat, dep } in the block's own frame
    const lateral = c => -c.x * f.y + c.y * f.x;
    const byType = t => units.filter(c => c.type === t).sort((a, b) => lateral(a) - lateral(b));
    let depth = 0, halfWidth = 0;
    const addRows = list => {
        for (let i = 0; i < list.length; i += BLOCK_FILES) {
            const row = list.slice(i, i + BLOCK_FILES);
            const width = row.reduce((s, c) => s + naturalWidth(c), 0) + UNIT_GAP * (row.length - 1);
            let lat = -width / 2;
            for (const c of row) {
                const w = naturalWidth(c);
                cells.push({ c, lat: lat + w / 2, dep: depth });
                lat += w + UNIT_GAP;
            }
            halfWidth = Math.max(halfWidth, width / 2);
            depth -= ROW_DEPTH;
        }
    };
    const cavalry = byType('cavalry');
    addRows(byType('infantry'));
    addRows(byType('artillery'));
    if (!cells.length) addRows(cavalry);
    else {
        cavalry.forEach((c, i) => {
            const left = i < cavalry.length / 2;
            const row = left ? i : i - Math.ceil(cavalry.length / 2);
            const off = halfWidth + FLANK_CLEARANCE + naturalWidth(c) / 2;
            cells.push({ c, lat: left ? -off : off, dep: -row * ROW_DEPTH });
        });
    }

    const taken = others.map(o => ({ x: o.x, y: o.y }));
    const isFree = p => taken.every(o => {
        const dx = p.x - o.x, dy = p.y - o.y;
        return Math.abs(-dx * f.y + dy * f.x) > 58 || Math.abs(dx * f.x + dy * f.y) > 18;
    });
    // Slide the whole block to the nearest clear ground.
    const place = (lat, dep) => cells.map(o => ({
        x: dest.x - f.y * (o.lat + lat) + f.x * (o.dep + dep),
        y: dest.y + f.x * (o.lat + lat) + f.y * (o.dep + dep)
    }));
    const shifts = [];
    for (let i = -6; i <= 6; i++) for (let j = -6; j <= 2; j++) shifts.push([i * 32, j * 22]);
    shifts.sort((a, b) => Math.hypot(...a) - Math.hypot(...b));
    let spots = place(0, 0);
    for (const [lat, dep] of shifts) {
        const tryAt = place(lat, dep);
        if (tryAt.every(isFree)) { spots = tryAt; break; }
    }
    return cells.map((o, i) => ({ c: o.c, facing, line: null, ...clampPt(spots[i]) }));
}
