// Drawing of units: soldiers, earthworks, orders, and the badge that follows
// each unit. Marks that must stay legible take their size from the zoom level.

import { pointAt, polylineLength } from './formations.js';

export const SIDE_COLORS = {
    1: { main: '#2b4f8e', light: '#5b7fc0', dark: '#16294b' },
    2: { main: '#9e2b25', light: '#c95f57', dark: '#54130f' }
};
export const GOLD = '#ffd23f';
const INK = '#1c140a';

// World size of one screen pixel, limited so marks don't swamp the map when
// zoomed far out or dwarf the soldiers when zoomed in.
export const pixel = zoom => 1 / Math.max(0.5, Math.min(2.2, zoom));

// --- Strokes -------------------------------------------------------------------

export function tracePolyline(ctx, pts) {
    ctx.beginPath();
    pts.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y));
}

// A bright line on a dark casing, readable over any terrain.
export function boldLine(ctx, pts, color, width, dash = []) {
    if (pts.length < 2) return;
    ctx.save();
    ctx.lineCap = ctx.lineJoin = 'round';
    tracePolyline(ctx, pts);
    ctx.strokeStyle = INK;
    ctx.lineWidth = width * 1.9;
    ctx.stroke();
    ctx.setLineDash(dash);
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke();
    ctx.restore();
}

export function arrowHead(ctx, x, y, angle, size, color) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    ctx.beginPath();
    ctx.moveTo(size, 0);
    ctx.lineTo(-size * 0.7, size * 0.75);
    ctx.lineTo(-size * 0.3, 0);
    ctx.lineTo(-size * 0.7, -size * 0.75);
    ctx.closePath();
    ctx.lineJoin = 'round';
    ctx.strokeStyle = INK;
    ctx.lineWidth = size * 0.35;
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.fill();
    ctx.restore();
}

// --- Orders --------------------------------------------------------------------

// A unit's orders: its route, destination, and any line it is to hold. Bold
// when selected, faint otherwise.
export function drawOrders(ctx, c, selected, zoom) {
    if (!c.alive || c.state === 'routing') return;
    const px = pixel(zoom);
    const color = selected ? GOLD : SIDE_COLORS[c.side].main;
    const goal = c.path ? c.path[c.path.length - 1] : null;
    ctx.save();
    if (!selected) ctx.globalAlpha = 0.38;

    if (c.holdLine) {
        const { pts, side } = c.holdLine;
        if (selected) boldLine(ctx, pts, color, 3.5 * px);
        else {
            tracePolyline(ctx, pts);
            ctx.strokeStyle = color;
            ctx.lineWidth = 2.5 * px;
            ctx.stroke();
        }
        facingTicks(ctx, pts, side, color, px * (selected ? 1.2 : 0.9));
    }
    if (goal) {
        const route = [{ x: c.x, y: c.y }, ...c.path.slice(c.pathIndex)];
        const dash = [9 * px, 6 * px];
        if (selected) boldLine(ctx, route, color, 3.5 * px, dash);
        else {
            tracePolyline(ctx, route);
            ctx.strokeStyle = color;
            ctx.lineWidth = 2 * px;
            ctx.setLineDash(dash);
            ctx.stroke();
            ctx.setLineDash([]);
        }
        // Destination: a ring, with an arrow for the way the unit will face.
        const r = (selected ? 9 : 6) * px;
        ctx.beginPath();
        ctx.arc(goal.x, goal.y, r, 0, Math.PI * 2);
        if (selected) {
            ctx.strokeStyle = INK;
            ctx.lineWidth = 6 * px;
            ctx.stroke();
        }
        ctx.strokeStyle = color;
        ctx.lineWidth = (selected ? 3 : 2) * px;
        ctx.stroke();
        const face = c.holdFacing ?? c.facing;
        arrowHead(ctx, goal.x + Math.cos(face) * r * 1.7, goal.y + Math.sin(face) * r * 1.7,
            face, (selected ? 7 : 4.5) * px, color);
    }
    ctx.restore();
}

// Short strokes on the enemy's side of a line, like a map's battle-line symbol.
function facingTicks(ctx, pts, side, color, px) {
    const len = polylineLength(pts);
    const n = Math.max(1, Math.round(len / (26 * px)));
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
        const s = (i + 0.5) / n * len;
        const p = pointAt(pts, s);
        const a = pointAt(pts, Math.max(0, s - 8)), b = pointAt(pts, Math.min(len, s + 8));
        const d = Math.hypot(b.x - a.x, b.y - a.y) || 1;
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x - (b.y - a.y) / d * side * 8 * px, p.y + (b.x - a.x) / d * side * 8 * px);
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = 2 * px;
    ctx.stroke();
}

// Where each unit would stand under a plan that hasn't been ordered yet.
// `slotsFor` gives the soldiers' places for units spread along the line.
export function drawPlan(ctx, plan, slotsFor, zoom) {
    const px = pixel(zoom);
    for (const o of plan) {
        if (o.line) {
            ctx.fillStyle = SIDE_COLORS[o.c.side].main;
            for (const s of slotsFor(o)) {
                ctx.beginPath();
                ctx.arc(s.x, s.y, o.c.stats.dotR, 0, Math.PI * 2);
                ctx.fill();
            }
        }
        arrowHead(ctx, o.x + Math.cos(o.facing) * 16 * px, o.y + Math.sin(o.facing) * 16 * px, o.facing, 7 * px, GOLD);
        drawBadge(ctx, o.c, o.x - Math.cos(o.facing) * 16 * px, o.y - Math.sin(o.facing) * 16 * px, px, false, 0.75);
    }
}

// --- Units -----------------------------------------------------------------------

function dotsPath(ctx, c, grow) {
    ctx.beginPath();
    for (const d of c.ranks) {
        ctx.moveTo(d.x + c.stats.dotR + grow, d.y);
        ctx.arc(d.x, d.y, c.stats.dotR + grow, 0, Math.PI * 2);
    }
}

export function drawUnit(ctx, c, selected, zoom) {
    if (!c.alive) return;
    const colors = SIDE_COLORS[c.side];
    const px = pixel(zoom);

    if (selected) {
        dotsPath(ctx, c, 5 * px);
        ctx.fillStyle = INK;
        ctx.fill();
        dotsPath(ctx, c, 3.5 * px);
        ctx.fillStyle = GOLD;
        ctx.fill();
    }

    // Earthworks: a berm across the front, thickening as it deepens; dashed
    // while digging is still in progress.
    if (c.entrenchment > 0.02) {
        ctx.save();
        ctx.strokeStyle = `rgba(74,58,38,${0.35 + 0.55 * c.entrenchment})`;
        ctx.lineWidth = 1.2 + 3 * c.entrenchment;
        ctx.setLineDash(c.digInOrdered && c.entrenchment < 1 ? [3, 3] : []);
        if (c.holdLine) {
            const { pts, side } = c.holdLine;
            const a = pts[0], b = pts[pts.length - 1];
            const d = Math.hypot(b.x - a.x, b.y - a.y) || 1;
            ctx.translate(-(b.y - a.y) / d * side * 7, (b.x - a.x) / d * side * 7);
            tracePolyline(ctx, pts);
        } else {
            const fx = Math.cos(c.facing), fy = Math.sin(c.facing);
            const cx = c.x + fx * 9, cy = c.y + fy * 9, half = Math.max(15, c.extent);
            tracePolyline(ctx, [{ x: cx + fy * half, y: cy - fx * half }, { x: cx - fy * half, y: cy + fx * half }]);
        }
        ctx.stroke();
        ctx.restore();
    }

    dotsPath(ctx, c, 0);
    ctx.fillStyle = c.state === 'routing' ? colors.light : colors.main;
    ctx.fill();

    // Volley: a flash from scattered muzzles along the firing line.
    if (c.target && c.fireCooldown > 1.05 && c.state !== 'melee') {
        ctx.beginPath();
        c.ranks.forEach((d, i) => {
            if (i % 3 || !d.foe) return;
            ctx.moveTo(d.x, d.y);
            ctx.lineTo(d.foe.x, d.foe.y);
        });
        ctx.strokeStyle = 'rgba(245,233,160,0.55)';
        ctx.lineWidth = 0.8;
        ctx.stroke();
    }
    // Hand-to-hand: sparks where blades meet.
    if (c.meleeCooldown > 0.55) {
        ctx.beginPath();
        for (const d of c.fighters()) {
            const mx = (d.x + d.foe.x) / 2, my = (d.y + d.foe.y) / 2;
            ctx.moveTo(mx - 1.8, my - 1.8); ctx.lineTo(mx + 1.8, my + 1.8);
            ctx.moveTo(mx + 1.8, my - 1.8); ctx.lineTo(mx - 1.8, my + 1.8);
        }
        ctx.strokeStyle = '#fff6cf';
        ctx.lineWidth = 0.9;
        ctx.stroke();
    }
}

// --- Badges ----------------------------------------------------------------------

const BADGE_W = 34, BADGE_H = 18;

// The badge floats just above the middle of the unit's soldiers.
export function badgePosition(c, zoom) {
    let x = 0, top = Infinity;
    for (const d of c.ranks) x += d.x;
    x /= c.ranks.length;
    for (const d of c.ranks) if (Math.abs(d.x - x) < 24) top = Math.min(top, d.y);
    if (top === Infinity) top = c.y;
    return { x, y: top - (BADGE_H / 2 + 8) * pixel(zoom) };
}

export function badgeHit(c, wx, wy, zoom) {
    const p = badgePosition(c, zoom), px = pixel(zoom);
    return Math.abs(wx - p.x) < BADGE_W / 2 * px && Math.abs(wy - p.y) < BADGE_H / 2 * px;
}

export function drawUnitBadge(ctx, c, selected, zoom) {
    if (!c.alive) return;
    const p = badgePosition(c, zoom), px = pixel(zoom);
    drawBadge(ctx, c, p.x, p.y, px, selected, 1);
    if (c.men < c.stats.men || c.morale < 100) {
        const w = (BADGE_W - 4) * px, y = p.y + (BADGE_H / 2 + 1.5) * px;
        ctx.fillStyle = 'rgba(0,0,0,0.55)';
        ctx.fillRect(p.x - w / 2, y, w, 3 * px);
        ctx.fillStyle = c.morale > 50 ? '#6aa84f' : '#e0502f';
        ctx.fillRect(p.x - w / 2, y, w * (c.morale / 100), 3 * px);
    }
}

function drawBadge(ctx, c, x, y, px, selected, alpha) {
    const colors = SIDE_COLORS[c.side];
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(x, y);
    ctx.scale(px, px);
    ctx.fillStyle = c.state === 'routing' ? colors.light : colors.main;
    ctx.strokeStyle = selected ? GOLD : '#f1e6c8';
    ctx.lineWidth = selected ? 3 : 1.3;
    ctx.beginPath();
    ctx.rect(-BADGE_W / 2, -BADGE_H / 2, BADGE_W, BADGE_H);
    ctx.fill();
    ctx.stroke();
    ctx.save();
    ctx.translate(-7.5, 0);
    ICONS[c.type](ctx);
    ctx.restore();
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 13px Georgia, serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(c.number, 8, 1);
    ctx.restore();
}

// Civil War branch insignia: crossed rifles, crossed sabres, crossed cannon.
function crossed(ctx, drawOne) {
    ctx.strokeStyle = ctx.fillStyle = '#ffe9a8';
    ctx.lineCap = 'round';
    for (const flip of [1, -1]) {
        ctx.save();
        ctx.scale(flip, 1);
        ctx.rotate(-Math.PI / 4);
        drawOne(ctx);
        ctx.restore();
    }
}
const ICONS = {
    infantry: ctx => crossed(ctx, () => {
        ctx.lineWidth = 1.3;
        ctx.beginPath(); ctx.moveTo(-3, 0); ctx.lineTo(8.5, 0); ctx.stroke();
        ctx.beginPath();                    // stock
        ctx.moveTo(-8, 0.4); ctx.lineTo(-8, 3); ctx.lineTo(-2, 0.9); ctx.lineTo(-2, -0.8);
        ctx.closePath(); ctx.fill();
    }),
    cavalry: ctx => crossed(ctx, () => {
        ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(-5, 0); ctx.quadraticCurveTo(3, 3, 8.5, -1.5); ctx.stroke();
        ctx.lineWidth = 1.2;                // guard and grip
        ctx.beginPath(); ctx.arc(-6, 0.3, 2, 0, Math.PI * 2); ctx.stroke();
    }),
    artillery: ctx => crossed(ctx, () => {
        ctx.beginPath();
        ctx.moveTo(-7, -2.2); ctx.lineTo(8, -1.3); ctx.lineTo(8, 1.3); ctx.lineTo(-7, 2.2);
        ctx.closePath(); ctx.fill();
        ctx.beginPath(); ctx.arc(-8, 0, 1.2, 0, Math.PI * 2); ctx.fill();
    })
};
