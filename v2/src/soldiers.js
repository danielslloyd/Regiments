// Movement of individual soldiers ("balls"). Each heads for its place in the
// formation, or the enemy it is fighting, steering around anyone in the way.
// No two may occupy the same ground, whichever unit or side they belong to.

import { WORLD_W, WORLD_H } from './terrain.js';

const BUCKET = 12;              // spatial hash cell; also the look-ahead distance
const COLS = Math.ceil(WORLD_W / BUCKET) + 1;
const ROWS = Math.ceil(WORLD_H / BUCKET) + 1;
const SEPARATION_PASSES = 5;
const PADDING = 0.3;            // clear ground kept between soldiers

const heads = new Int32Array(COLS * ROWS);
let links = new Int32Array(1024);

const bucketX = x => Math.max(0, Math.min(COLS - 1, (x / BUCKET) | 0));
const bucketY = y => Math.max(0, Math.min(ROWS - 1, (y / BUCKET) | 0));

function buildHash(dots) {
    if (links.length < dots.length) links = new Int32Array(dots.length * 2);
    heads.fill(-1);
    for (let i = 0; i < dots.length; i++) {
        const b = bucketY(dots[i].y) * COLS + bucketX(dots[i].x);
        links[i] = heads[b];
        heads[b] = i;
    }
}

export function moveSoldiers(companies, dt, map) {
    const dots = [];
    for (const c of companies) {
        if (!c.alive) continue;
        c.assignGoals(dt, map);
        for (const d of c.ranks) dots.push(d);
    }
    buildHash(dots);
    for (let i = 0; i < dots.length; i++) steer(dots, i, dt);
    for (const d of dots) { d.x += d.vx * dt; d.y += d.vy * dt; }
    separateSoldiers(dots);
}

// Set a soldier's velocity: toward its goal, bending round blockers ahead.
function steer(dots, i, dt) {
    const d = dots[i];
    const dx = d.goalX - d.x, dy = d.goalY - d.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.4) { d.vx = d.vy = 0; return; }
    // Ease into a slot, but go at an enemy flat out.
    const speed = Math.min(d.maxSpeed, d.rushing ? Infinity : dist * 3.5, dist / dt);
    const ux = dx / dist, uy = dy / dist;
    const r = d.owner.stats.dotR;
    let bend = 0, strongest = 0, facingWall = false;
    const bx = bucketX(d.x), by = bucketY(d.y);
    for (let y = Math.max(0, by - 1); y <= Math.min(ROWS - 1, by + 1); y++) {
        for (let x = Math.max(0, bx - 1); x <= Math.min(COLS - 1, bx + 1); x++) {
            for (let j = heads[y * COLS + x]; j !== -1; j = links[j]) {
                if (j === i) continue;
                const o = dots[j];
                if (o === d.foe) continue;      // closing to strike, not passing
                const px = o.x - d.x, py = o.y - d.y;
                const ahead = px * ux + py * uy;
                if (ahead <= 0 || ahead > Math.min(BUCKET, dist)) continue;
                const lat = -px * uy + py * ux;
                const clear = r + o.owner.stats.dotR + PADDING + 0.4;
                if (Math.abs(lat) >= clear) continue;
                if (o.vx * ux + o.vy * uy > speed * 0.7) continue; // same way, same pace
                const w = 1 - ahead / BUCKET;
                const unit = o.owner;
                const wall = unit !== d.owner && unit.inPlace;
                if (wall === facingWall ? w <= strongest : facingWall) continue;
                strongest = w;
                facingWall = wall;
                if (wall) {
                    // A standing unit is a wall: go round its nearer end, and
                    // stick to that side until clear of it (and any neighbour).
                    if (d.detourTime <= 0) {
                        const middle = -(unit.x - d.x) * uy + (unit.y - d.y) * ux;
                        d.detourSide = middle > 0 ? -1 : 1;
                    }
                    bend = d.detourSide * (0.5 + w * 6);
                } else {
                    // Pass on the open side; dead ahead, everyone keeps the
                    // same hand so opposing files slip past each other.
                    bend = (lat > 0.05 ? -1 : 1) * (0.5 + w * 1.3);
                }
            }
        }
    }
    d.detourTime = facingWall ? 1.5 : Math.max(0, d.detourTime - dt);
    const vx = ux - uy * bend, vy = uy + ux * bend;
    const n = Math.hypot(vx, vy);
    d.vx = vx / n * speed;
    d.vy = vy / n * speed;
}

// Push overlapping soldiers apart. Men standing at their post give way less
// than men on the move.
export function separateSoldiers(dots) {
    for (let pass = 0; pass < SEPARATION_PASSES; pass++) {
        buildHash(dots);
        let moved = false;
        for (let i = 0; i < dots.length; i++) {
            const a = dots[i];
            const bx = bucketX(a.x), by = bucketY(a.y);
            for (let y = Math.max(0, by - 1); y <= Math.min(ROWS - 1, by + 1); y++) {
                for (let x = Math.max(0, bx - 1); x <= Math.min(COLS - 1, bx + 1); x++) {
                    for (let j = heads[y * COLS + x]; j !== -1; j = links[j]) {
                        if (j <= i) continue;
                        const b = dots[j];
                        const min = a.owner.stats.dotR + b.owner.stats.dotR + PADDING;
                        let dx = b.x - a.x, dy = b.y - a.y;
                        const sq = dx * dx + dy * dy;
                        if (sq >= min * min) continue;
                        let d = Math.sqrt(sq);
                        if (d < 0.01) { dx = Math.cos(i * 2.4 + j); dy = Math.sin(i * 2.4 + j); d = 1; }
                        const push = min - Math.sqrt(sq);
                        const wa = a.vx || a.vy ? 1 : 0.25, wb = b.vx || b.vy ? 1 : 0.25;
                        const ka = push * wa / (wa + wb) / d, kb = push * wb / (wa + wb) / d;
                        a.x -= dx * ka; a.y -= dy * ka;
                        b.x += dx * kb; b.y += dy * kb;
                        moved = true;
                    }
                }
            }
        }
        for (const d of dots) {
            d.x = Math.max(2, Math.min(WORLD_W - 2, d.x));
            d.y = Math.max(2, Math.min(WORLD_H - 2, d.y));
        }
        if (!moved) break;
    }
}
