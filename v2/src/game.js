// Play mode: select companies (click, box or lasso) and issue orders — move
// (right-click), hold a line (right-drag, or the Hold Line command), dig in, or
// halt. The opposing side is run by the tactical AI.

import { planHoldLine, planBlock, lineSlots } from './formations.js';
import { moveSoldiers } from './soldiers.js';
import {
    drawUnit, drawUnitBadge, drawOrders, drawPlan, badgeHit, badgePosition, boldLine, tracePolyline, pixel, GOLD
} from './unitview.js';
import { AIController } from './ai.js';

const PLAYER_SIDE = 1;
const DRAG_PIXELS = 7;          // pointer travel that turns a click into a drag
const MAX_STEP = 0.035;         // longest simulation step, seconds

export class Game {
    constructor(app) {
        this.app = app;
        this.selected = new Set();
        // Gesture in progress: { kind: 'select' | 'line', button, points, end, moved, shift }
        this.drag = null;
        this.paused = false;
        this.speed = 1;
        // 'select' = left-drag selects units; 'holdline' = it draws a hold line.
        this.commandMode = 'select';
        this.selectShape = 'rect';  // 'rect' | 'lasso'
        this.ai = new AIController(app, 2, 'normal');
    }

    reset() {
        this.selected.clear();
        this.drag = null;
        this.commandMode = 'select';
        this.paused = false;
        this.ai.reset();
        this.updateCommandButtons();
    }

    // --- Command mode -------------------------------------------------------

    setCommandMode(mode) {
        // Hold Line needs a selection to act on.
        if (mode === 'holdline' && !this.selectedCompanies().length) {
            this.app.flashStatus('Select companies first, then draw a hold line.');
            return;
        }
        this.commandMode = this.commandMode === mode ? 'select' : mode;
        this.drag = null;
        this.updateCommandButtons();
    }

    updateCommandButtons() {
        const btn = document.getElementById('btn-holdline');
        if (btn) btn.classList.toggle('active', this.commandMode === 'holdline');
        document.querySelectorAll('[data-select]').forEach(b =>
            b.classList.toggle('active', b.dataset.select === this.selectShape));
    }

    setSelectShape(shape) {
        this.selectShape = shape;
        if (this.drag && this.drag.kind === 'select') this.drag = null;
        this.updateCommandButtons();
    }

    cancel() {
        this.drag = null;
        this.commandMode = 'select';
        this.updateCommandButtons();
    }

    selectedCompanies() {
        return this.app.companies.filter(c => this.selected.has(c.id) && c.alive);
    }

    // --- Input --------------------------------------------------------------

    onPointerDown(wx, wy, button, shift) {
        if (button !== 0 && button !== 2) return;
        const drawing = button === 2 || this.commandMode === 'holdline';
        if (drawing && !this.selectedCompanies().length) {
            if (button === 2) this.app.flashStatus('Select companies first.');
            this.cancel();
            return;
        }
        if (!drawing && !shift) this.selected.clear();
        const p = { x: wx, y: wy };
        this.drag = { kind: drawing ? 'line' : 'select', button, points: [p], end: p, moved: false, shift };
    }

    onPointerMove(wx, wy, shift) {
        const d = this.drag;
        if (!d) return;
        d.end = { x: wx, y: wy };
        d.shift = shift;
        const zoom = this.app.camera.zoom;
        if (Math.hypot(wx - d.points[0].x, wy - d.points[0].y) * zoom > DRAG_PIXELS) d.moved = true;
        const last = d.points[d.points.length - 1];
        if (Math.hypot(wx - last.x, wy - last.y) > 3) d.points.push(d.end);
    }

    // Shift pressed or released mid-drag.
    setShift(shift) { if (this.drag) this.drag.shift = shift; }

    onPointerUp(wx, wy, button, shift) {
        const d = this.drag;
        if (!d) return;
        this.onPointerMove(wx, wy, shift);
        this.drag = null;
        if (d.button !== button) return; // buttons got tangled; drop the gesture
        if (d.kind === 'select') {
            if (d.moved) this.selectArea(d); else this.selectAt(wx, wy);
            return;
        }
        const wasHoldLine = this.commandMode === 'holdline';
        this.commandMode = 'select';
        this.updateCommandButtons();
        if (d.moved) this.issueHoldLine(this.drawnLine(d));
        // In Hold Line mode a plain right-click just cancels the mode.
        else if (!wasHoldLine) this.issueMoveOrder(wx, wy);
    }

    // The line being drawn: the cursor's trail, or straight while Shift is held.
    drawnLine(d) {
        const last = d.points[d.points.length - 1];
        if (d.shift) return [d.points[0], d.end];
        return last === d.end ? d.points : [...d.points, d.end];
    }

    playerCompanies() {
        return this.app.companies.filter(c => c.alive && c.side === PLAYER_SIDE);
    }

    selectAt(wx, wy) {
        const zoom = this.app.camera.zoom;
        let best = null, bestDist = 9 * pixel(zoom);
        for (const c of this.playerCompanies()) {
            if (badgeHit(c, wx, wy, zoom)) { best = c; bestDist = 0; }
            for (const s of c.ranks) {
                const dist = Math.hypot(s.x - wx, s.y - wy);
                if (dist < bestDist) { best = c; bestDist = dist; }
            }
        }
        if (best) this.selected.add(best.id);
    }

    // Select units with their badge or a quarter of their men inside the area.
    selectArea(d) {
        const a = d.points[0], b = d.end;
        const inside = this.selectShape === 'lasso'
            ? p => inPolygon(p, d.points)
            : p => p.x >= Math.min(a.x, b.x) && p.x <= Math.max(a.x, b.x) &&
                   p.y >= Math.min(a.y, b.y) && p.y <= Math.max(a.y, b.y);
        for (const c of this.playerCompanies()) {
            if (c.ranks.filter(inside).length >= c.men / 4 || inside(badgePosition(c, this.app.camera.zoom))) {
                this.selected.add(c.id);
            }
        }
    }

    // --- Orders -------------------------------------------------------------

    // The enemy's centre, or due east of `from` if there is none.
    enemyCentre(from) {
        const foes = this.app.companies.filter(c => c.side !== PLAYER_SIDE && c.alive);
        if (!foes.length) return { x: from.x + 1000, y: from.y };
        return {
            x: foes.reduce((s, c) => s + c.x, 0) / foes.length,
            y: foes.reduce((s, c) => s + c.y, 0) / foes.length
        };
    }

    issuePlan(plan, hold) {
        const obeyed = plan.filter(o => o.c.orderTo(this.app.map, o, hold)).length;
        if (obeyed < plan.length) {
            this.app.flashStatus(`${plan.length - obeyed} of ${plan.length} companies can't comply (routing or no route).`);
        }
        return obeyed;
    }

    issueMoveOrder(wx, wy) {
        const units = this.selectedCompanies();
        if (!units.length) return;
        const dest = { x: wx, y: wy };
        const enemy = this.enemyCentre(dest);
        const facing = Math.atan2(enemy.y - wy, enemy.x - wx);
        const others = this.playerCompanies().filter(c => !this.selected.has(c.id) && c.state !== 'routing')
            .map(c => c.path ? c.path[c.path.length - 1] : c);
        this.issuePlan(planBlock(units, dest, facing, others), false);
    }

    planLine(points) {
        return planHoldLine(this.selectedCompanies(), points, this.enemyCentre(points[0]));
    }

    issueHoldLine(points) {
        const plan = this.planLine(points);
        if (plan.length && this.issuePlan(plan, true) === plan.length) {
            this.app.flashStatus(`Holding the line — ${plan.length} companies deploying.`);
        }
    }

    orderDigIn() {
        const targets = this.selectedCompanies();
        if (!targets.length) { this.app.flashStatus('Select companies to dig in.'); return; }
        for (const c of targets) c.orderDigIn();
        this.app.flashStatus(`${targets.length} companies digging in.`);
    }

    orderStop() {
        for (const c of this.selectedCompanies()) c.orderStop();
    }

    // --- Loop ---------------------------------------------------------------

    update(dt) {
        if (this.paused) return;
        const scaled = dt * this.speed;
        this.ai.update(scaled);
        // Small steps, so fast-forwarding never lets soldiers jump each other.
        const steps = Math.ceil(scaled / MAX_STEP);
        const { map, companies } = this.app;
        for (let i = 0; i < steps; i++) {
            for (const c of companies) c.update(scaled / steps, map, companies);
            moveSoldiers(companies, scaled / steps, map);
        }
    }

    draw(ctx, zoom) {
        const companies = this.app.companies;
        const isSelected = c => this.selected.has(c.id);
        // Selected units' orders go on top of everyone else's.
        for (const c of companies) if (!isSelected(c)) drawOrders(ctx, c, false, zoom);
        for (const c of companies) if (isSelected(c)) drawOrders(ctx, c, true, zoom);
        for (const c of companies) drawUnit(ctx, c, isSelected(c), zoom);
        for (const c of companies) drawUnitBadge(ctx, c, isSelected(c), zoom);

        const d = this.drag;
        if (!d || !d.moved) return;
        const px = pixel(zoom);
        if (d.kind === 'line') {
            const line = this.drawnLine(d);
            boldLine(ctx, line, GOLD, 4 * px);
            drawPlan(ctx, this.planLine(line), o => lineSlots(o.line, o.c.men, o.c.stats, this.app.map), zoom);
            return;
        }
        const a = d.points[0], b = d.end;
        const outline = this.selectShape === 'lasso'
            ? [...d.points, b, a]
            : [a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }, a];
        tracePolyline(ctx, outline);
        ctx.fillStyle = 'rgba(255,210,63,0.2)';
        ctx.fill();
        boldLine(ctx, outline, GOLD, 2.5 * px);
    }

    statusText() {
        const blue = this.app.companies.filter(c => c.side === 1 && c.alive);
        const red = this.app.companies.filter(c => c.side === 2 && c.alive);
        const blueMen = blue.reduce((s, c) => s + c.men, 0);
        const redMen = red.reduce((s, c) => s + c.men, 0);
        if (!blue.length && red.length) return 'Red side wins!';
        if (!red.length && blue.length) return 'Blue side wins!';
        if (!red.length && !blue.length) return 'Mutual destruction.';
        return `Blue: ${blue.length} companies, ${blueMen} men  |  Red: ${red.length} companies, ${redMen} men`;
    }
}

function inPolygon(p, poly) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const a = poly[i], b = poly[j];
        if ((a.y > p.y) !== (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
    }
    return inside;
}
