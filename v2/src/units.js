// A Company is the basic unit: a block of soldier dots that marches in
// column and deploys into line when halted or fighting.

import { elevationAt, isForestAt, WORLD_W, WORLD_H } from './terrain.js';
import { corridorHalfWidth, findPath, straightClear, isPassable } from './pathfinding.js';
import { lineSlots, closeSpacing } from './formations.js';

// ballR is the unit's ball-fitting radius in grid cells (used by pathfinding
// and corridor-width queries): heavier units fit through fewer gaps.
// maxSpacing is the furthest apart soldiers will stand to cover a held line;
// melee is each man's hand-to-hand strength.
const TYPE_STATS = {
    infantry:  { men: 30, speed: 28, range: 60,  firepower: 1.0, dotR: 1.6, ballR: 1.6, maxSpacing: 9,  melee: 1.0 },
    cavalry:   { men: 16, speed: 55, range: 50,  firepower: 0.9, dotR: 2.1, ballR: 2.4, maxSpacing: 16, melee: 1.8 },
    artillery: { men: 6,  speed: 14, range: 150, firepower: 4.0, dotR: 2.8, ballR: 3.6, maxSpacing: 30, melee: 0.3 }
};

// Seconds of stationary work to fully entrench.
const DIG_IN_TIME = 6;
// Below this range (man to man) units close to fight hand-to-hand, and
// earthworks no longer shield.
const HAND_TO_HAND = 18;
// How far out units keep track of individual enemy soldiers.
const AWARENESS = 130;

let nextId = 1;

export class Company {
    constructor(side, type, x, y, number = 1) {
        this.id = nextId++;
        this.side = side;            // 1 = blue, 2 = red
        this.type = type;
        this.number = number;
        this.x = x;
        this.y = y;
        this.facing = side === 1 ? 0 : Math.PI; // blue faces east, red west
        this.stats = TYPE_STATS[type];
        this.ballRadius = this.stats.ballR;
        this.men = this.stats.men;
        // How wide (world units, per side) the unit may deploy while marching;
        // updated from the local reachable corridor each frame it moves.
        this.marchHalfWidth = 30;
        this.morale = 100;
        this.state = 'idle';         // idle | moving | fighting | charging | melee | evading | routing
        this.path = null;
        this.pathIndex = 0;
        this.fireCooldown = 0;
        this.target = null;
        // Defensive works: 0 = in the open, 1 = fully entrenched.
        this.entrenchment = 0;
        this.digInOrdered = false;
        // Hold-line orders: hold a position and face a fixed direction.
        this.holding = false;
        this.holdFacing = null;
        this.holdTarget = null;
        this.holdLine = null;        // stretch of line to cover: { pts, side }
        this.disengaging = false;    // ordered out of a fight: march, don't engage
        this.contacts = [];          // enemies by distance; see survey()
        this.meleeCooldown = 0;
        this.resumeDelay = 0;
        this.chargeRun = 0;          // ground covered in the current charge
        this.swapTimer = 0;
        this.lag = 0;                // soldiers' mean distance from their slots
        this.extent = 0;             // distance from centre to furthest soldier
        // Recomputed each frame from the tactical situation.
        this.incomingMult = 1;
        this.flanked = false;
        // Set by the AI to remember where it last sent this company.
        this.aiGoal = null;
        // Soldier dots: current positions + formation slot offsets
        this.dots = [];
        for (let i = 0; i < this.men; i++) {
            this.dots.push({ x, y, vx: 0, vy: 0, goalX: x, goalY: y, maxSpeed: 0, rushing: false,
                detourSide: 1, detourTime: 0, alive: true, owner: this, foe: null, foeDist: Infinity });
        }
        // The living, in slot order.
        this.ranks = [...this.dots];
        this.snapToFormation();
    }

    get alive() { return this.men > 0; }

    // Caught up in combat rather than following orders.
    get engaged() { return ['fighting', 'charging', 'melee', 'evading'].includes(this.state); }

    // Standing in formation, not going anywhere.
    get inPlace() { return ['idle', 'fighting', 'melee'].includes(this.state) && this.lag < 6; }

    clearOrders() {
        this.path = null;
        this.holding = false;
        this.holdTarget = null;
        this.holdFacing = null;
        this.holdLine = null;
        this.disengaging = false;
    }

    // March along a path. An order leading away from the enemy at hand breaks
    // off the fight.
    setPath(path) {
        if (this.state === 'routing') return;
        const end = path && path[path.length - 1];
        const foe = this.contacts[0];
        this.disengaging = !!(end && this.engaged && foe &&
            Math.hypot(end.x - foe.x, end.y - foe.y) > Math.hypot(this.x - foe.x, this.y - foe.y) + 20);
        this.path = path && path.length > 1 ? path : null;
        this.pathIndex = 0;
        this.target = null;
        this.state = this.path ? 'moving' : 'idle';
        // Marching abandons any earthworks and cancels the dig-in effort.
        if (this.state === 'moving') {
            this.entrenchment = 0;
            this.digInOrdered = false;
        }
    }

    // Carry out one entry of a formation plan (see formations.js). With `hold`
    // the unit defends the spot, returning to it after any fight; otherwise
    // it's a plain move. Returns false if there is no way there.
    orderTo(map, { x, y, facing, line = null }, hold) {
        if (this.state === 'routing') return false;
        const path = findPath(map, this, { x, y }, this.ballRadius);
        if (!path) return false;
        this.clearOrders();
        this.setPath(path);
        this.holding = hold;
        this.holdFacing = facing;
        this.holdTarget = path[path.length - 1]; // may be snapped to passable ground
        this.holdLine = line;
        return true;
    }

    // Order the unit to entrench where it stands. It only makes progress while
    // stationary (see update); issuing a move cancels it.
    orderDigIn() {
        if (this.state === 'routing') return;
        this.digInOrdered = true;
    }

    // Halt in place, dropping any move/hold order (keeps entrenchment).
    orderStop() {
        if (this.state === 'routing') return;
        this.clearOrders();
        if (this.state === 'moving') this.state = 'idle';
    }

    // Effective firing range, extended a little when shooting downhill.
    effectiveRange(map, target) {
        const dz = elevationAt(map, this.x, this.y) - elevationAt(map, target.x, target.y);
        return this.stats.range * (1 + Math.max(0, dz) * 0.04);
    }

    // Fire a volley at target, factoring in the high-ground advantage and the
    // offensive edge from being dug in. Defensive modifiers (cover, earthworks,
    // flanking) are applied on the receiving end via incomingMult.
    fireAt(target, map, menFiring = this.men) {
        const dz = elevationAt(map, this.x, this.y) - elevationAt(map, target.x, target.y);
        const highGround = 1 + Math.max(-0.4, Math.min(0.7, dz * 0.13));
        const dugOffense = 1 + this.entrenchment * 0.2;
        const volley = menFiring * this.stats.firepower * 0.08 * highGround * dugOffense;
        target.takeCasualties(volley);
    }

    // Formation slot offsets in local space (x = along facing, y = across).
    // Column while moving (narrow front), line when idle/fighting (wide front).
    formationSlots() {
        const alive = this.ranks.length;
        const spacing = closeSpacing(this.stats);
        const slots = [];
        if (this.state === 'moving') {
            // March as wide abreast as the reachable corridor allows: fit as
            // many files as span the corridor, then stack the rest in rows
            // behind. Defiles squeeze the column to a single file.
            const maxFiles = this.type === 'artillery' ? 2 : 8;
            const fitFiles = Math.floor((this.marchHalfWidth * 2) / spacing) + 1;
            const filesAcross = Math.max(1, Math.min(maxFiles, alive, fitFiles));
            for (let i = 0; i < alive; i++) {
                const row = Math.floor(i / filesAcross);
                const col = i % filesAcross;
                const rowLen = Math.min(filesAcross, alive - row * filesAcross);
                slots.push({
                    along: -row * spacing,
                    across: (col - (rowLen - 1) / 2) * spacing
                });
            }
        } else {
            const ranks = this.type === 'artillery' ? 1 : 2;
            const perRank = Math.ceil(alive / ranks);
            for (let i = 0; i < alive; i++) {
                const rank = Math.floor(i / perRank);
                const col = i % perRank;
                const rankLen = Math.min(perRank, alive - rank * perRank);
                slots.push({
                    along: -rank * spacing,
                    across: (col - (rankLen - 1) / 2) * spacing
                });
            }
        }
        return slots;
    }

    slotWorldPositions(map) {
        const onLine = this.holdLine && (this.state === 'idle' || this.state === 'fighting' || this.state === 'melee') &&
            !this.path && Math.hypot(this.x - this.holdTarget.x, this.y - this.holdTarget.y) < 30;
        if (onLine) {
            const cached = this._lineSlots;
            if (!cached || cached.line !== this.holdLine || cached.slots.length !== this.ranks.length) {
                this._lineSlots = { line: this.holdLine, slots: lineSlots(this.holdLine, this.ranks.length, this.stats, map) };
            }
            return this._lineSlots.slots;
        }
        const cos = Math.cos(this.facing), sin = Math.sin(this.facing);
        return this.formationSlots().map(s => ({
            x: this.x + cos * s.along - sin * s.across,
            y: this.y + sin * s.along + cos * s.across
        }));
    }

    snapToFormation() {
        const targets = this.slotWorldPositions();
        this.ranks.forEach((d, i) => {
            d.x = targets[i].x;
            d.y = targets[i].y;
        });
    }

    terrainSpeedFactor(map) {
        let factor = 1;
        if (isForestAt(map, this.x, this.y)) factor *= 0.55;
        // Penalize the slope along the direction of travel.
        if (this.path && this.pathIndex < this.path.length) {
            const ahead = this.path[this.pathIndex];
            const dist = Math.hypot(ahead.x - this.x, ahead.y - this.y) || 1;
            const here = elevationAt(map, this.x, this.y);
            const there = elevationAt(map, ahead.x, ahead.y);
            const grade = Math.abs(there - here) / (dist / 10);
            factor *= 1 / (1 + grade * 1.2);
        }
        return Math.max(0.2, factor);
    }

    // --- Situation ------------------------------------------------------------

    // Measure every enemy nearby, soldier to soldier (a unit strung out along a
    // line is as close as its closest man). Also finds each man's nearest foe.
    survey(companies) {
        for (const d of this.ranks) { d.foe = null; d.foeDist = Infinity; }
        this.contacts = [];
        for (const other of companies) {
            if (other.side === this.side || !other.alive) continue;
            const apart = Math.hypot(other.x - this.x, other.y - this.y);
            const reach = Math.max(this.stats.range * 1.6, AWARENESS);
            let best = Infinity, spot = other;
            const near = [];
            if (apart - this.extent - other.extent < reach) {
                for (const d of this.ranks) {
                    let mine = Infinity, foe = null;
                    for (const o of other.ranks) {
                        const dx = o.x - d.x, dy = o.y - d.y;
                        const sq = dx * dx + dy * dy;
                        if (sq < mine) { mine = sq; foe = o; }
                    }
                    mine = Math.sqrt(mine);
                    near.push(mine);
                    if (mine < d.foeDist) { d.foeDist = mine; d.foe = foe; }
                    if (mine < best) { best = mine; spot = foe; }
                }
            } else best = apart - this.extent - other.extent;
            this.contacts.push({ c: other, dist: best, x: spot.x, y: spot.y, near });
        }
        this.contacts.sort((a, b) => a.dist - b.dist);
    }

    // Decide whether to break from orders: horse look for a fight, foot go for
    // the guns but keep away from horse, gunners get clear of everyone.
    // Returns { kind: 'charge' | 'evade', contact } or null.
    chooseReaction(map) {
        const contacts = this.contacts;
        const evading = this.state === 'evading';
        const steady = this.morale >= 35;
        const canReach = k => k.dist < HAND_TO_HAND || straightClear(map, this.ballRadius, this, k);
        const nearestOf = (test, reach) => contacts.find(k => k.dist < reach && test(k.c) && canReach(k));

        if (this.type === 'artillery') {
            const threat = contacts.find(k => k.c.type !== 'artillery' && k.c.state !== 'routing');
            return threat && threat.dist < (evading ? 105 : 80) ? { kind: 'evade', contact: threat } : null;
        }
        if (this.type === 'cavalry') {
            if (!steady) return null;
            // A marching column is only drawn off by enemies close at hand.
            const reach = this.digInOrdered ? HAND_TO_HAND : this.path ? 55 : this.holding ? 85 : 120;
            let best = null, bestScore = Infinity;
            for (const k of contacts) {
                if (k.dist >= reach) break;
                const score = (k.dist + 15) * (k.c.type === 'artillery' ? 0.5 : 1);
                if (score < bestScore && canReach(k)) { best = k; bestScore = score; }
            }
            return best && { kind: 'charge', contact: best };
        }
        // Infantry
        const inContact = this.fighters().length > 0;
        const horse = contacts.find(k => k.c.type === 'cavalry' && k.c.state !== 'routing');
        const stand = this.holding || this.digInOrdered;
        if (horse && !stand && !inContact && horse.dist < (evading ? 65 : 45)) return { kind: 'evade', contact: horse };
        if (!steady || this.digInOrdered) return null;
        const guns = nearestOf(c => c.type === 'artillery', this.holding ? 45 : 90);
        if (guns) return { kind: 'charge', contact: guns };
        // A held line receives the enemy where it stands; see assignGoals.
        const close = !this.holding && nearestOf(c => c.type === 'infantry', HAND_TO_HAND);
        return close ? { kind: 'charge', contact: close } : null;
    }

    // Soldiers within arm's reach of an enemy.
    fighters() {
        return this.ranks.filter(d => d.foe && d.foeDist < this.stats.dotR + d.foe.owner.stats.dotR + 2.5);
    }

    // Hand-to-hand: every man in contact strikes whoever he is facing.
    strike(fighters) {
        if (this.meleeCooldown > 0) return;
        this.meleeCooldown = 0.8;
        const byEnemy = new Map();
        for (const d of fighters) {
            const owner = d.foe.owner;
            if (!byEnemy.has(owner)) byEnemy.set(owner, []);
            byEnemy.get(owner).push(d.foe);
        }
        // Horse arriving at the gallop hit twice as hard.
        const shock = this.type === 'cavalry' && this.chargeRun > 25 ? 2 : 1;
        this.chargeRun = 0;
        for (const [enemy, foes] of byEnemy) {
            const power = this.stats.melee * (enemy.type === 'artillery' ? 1.4 : 1);
            enemy.takeCasualties(foes.length * 0.16 * power * shock, foes);
        }
    }

    // Step the whole unit in a direction, bearing off if the ground is
    // impassable. Leaving a position abandons its earthworks.
    advance(map, angle, distance) {
        this.entrenchment = 0;
        const blocked = !isPassable(map, this.ballRadius, this.x, this.y);
        for (const turn of [0, 0.5, -0.5, 1, -1, 1.5, -1.5]) {
            const x = this.x + Math.cos(angle + turn) * distance;
            const y = this.y + Math.sin(angle + turn) * distance;
            const ahead = Math.max(distance, 6);
            if (blocked || isPassable(map, this.ballRadius,
                this.x + Math.cos(angle + turn) * ahead, this.y + Math.sin(angle + turn) * ahead)) {
                this.x = Math.max(6, Math.min(WORLD_W - 6, x));
                this.y = Math.max(6, Math.min(WORLD_H - 6, y));
                return;
            }
        }
    }

    followPath(dt, map) {
        // Widen/narrow the marching front to the local corridor.
        this.marchHalfWidth = corridorHalfWidth(map, this.ballRadius, this.x, this.y, this.facing);
        // Don't outrun soldiers held up behind an obstruction.
        const pace = Math.max(0.15, Math.min(1, 1 - (this.lag - 18) / 30));
        let remaining = this.stats.speed * this.terrainSpeedFactor(map) * pace * dt;
        while (remaining > 0 && this.pathIndex < this.path.length) {
            const wp = this.path[this.pathIndex];
            const dx = wp.x - this.x, dy = wp.y - this.y;
            const d = Math.hypot(dx, dy);
            if (d < 1) { this.pathIndex++; continue; }
            this.facing = Math.atan2(dy, dx);
            const step = Math.min(remaining, d);
            this.x += (dx / d) * step;
            this.y += (dy / d) * step;
            remaining -= step;
        }
        if (this.pathIndex >= this.path.length) {
            this.path = null;
            this.state = 'idle';
            this.disengaging = false;
        }
    }

    // After a fight, pick the interrupted march back up or return to the post.
    resumeOrders(map) {
        const goal = this.path ? this.path[this.path.length - 1] : this.holding ? this.holdTarget : null;
        if (!goal || Math.hypot(goal.x - this.x, goal.y - this.y) < 12) {
            this.path = null;
            this.state = 'idle';
            return;
        }
        if (this.resumeDelay > 0) { this.state = 'idle'; return; }
        this.resumeDelay = 1;
        const path = findPath(map, this, goal, this.ballRadius);
        if (path && path.length > 1) {
            this.path = path;
            this.pathIndex = 0;
            this.state = 'moving';
            this.entrenchment = 0;
        } else {
            this.path = null;
            this.state = 'idle';
        }
    }

    // --- Per-step update: decisions, combat, and the unit's own position. The
    // soldiers follow in soldiers.js. ---

    update(dt, map, companies) {
        if (!this.alive) return;
        this.fireCooldown = Math.max(0, this.fireCooldown - dt);
        this.meleeCooldown = Math.max(0, this.meleeCooldown - dt);
        this.resumeDelay = Math.max(0, this.resumeDelay - dt);
        this.survey(companies);
        const nearest = this.contacts[0] || null;
        const nearestDist = nearest ? nearest.dist : Infinity;

        // --- Flanking: fire arriving from a wide arc is far more demoralizing
        // and deadly than a clean frontal fight. Measure the angular arc the
        // attackers occupy; a spread beyond ~145 deg counts as being flanked.
        this.flanked = false;
        let flankFactor = 0;
        const threats = this.contacts.filter(k => k.dist < this.stats.range * 1.5)
            .map(k => Math.atan2(k.c.y - this.y, k.c.x - this.x));
        if (threats.length >= 2) {
            threats.sort((a, b) => a - b);
            let maxGap = (threats[0] + Math.PI * 2) - threats[threats.length - 1];
            for (let i = 1; i < threats.length; i++) maxGap = Math.max(maxGap, threats[i] - threats[i - 1]);
            const spread = Math.PI * 2 - maxGap;
            if (spread > Math.PI * 0.8) {
                this.flanked = true;
                flankFactor = Math.min(1, (spread - Math.PI * 0.8) / (Math.PI * 0.9));
            }
        }

        // --- Entrenchment: build while ordered and stationary, lost on the march.
        if (this.digInOrdered && (this.state === 'idle' || this.state === 'fighting')) {
            this.entrenchment = Math.min(1, this.entrenchment + dt / DIG_IN_TIME);
        }

        // --- Situational incoming-damage multiplier (used by takeCasualties). ---
        let incoming = 1;
        if (this.entrenchment > 0 && nearestDist >= HAND_TO_HAND) incoming *= 1 - this.entrenchment * 0.55;
        if (isForestAt(map, this.x, this.y)) incoming *= 0.75;
        if (flankFactor > 0) incoming *= 1 + flankFactor * 0.7;
        this.incomingMult = incoming;

        this.target = null;
        if (this.state === 'routing') {
            // Flee toward own map edge; recover when far from enemies.
            const fleeDir = this.side === 1 ? Math.PI : 0;
            this.facing = fleeDir;
            this.advance(map, fleeDir, this.stats.speed * 1.2 * dt);
            this.morale += dt * 4;
            if (this.morale >= 50 || nearestDist > 320) {
                this.morale = Math.max(this.morale, 50);
                this.state = 'idle';
            }
            return;
        }

        const fighters = this.fighters();
        if (fighters.length) this.strike(fighters);

        if (this.disengaging && this.path) {
            this.state = 'moving';
            this.followPath(dt, map);
            return;
        }

        const reaction = this.chooseReaction(map);
        const speed = this.stats.speed * (isForestAt(map, this.x, this.y) ? 0.55 : 1);
        const fireTarget = nearest && nearestDist <= this.effectiveRange(map, nearest.c) ? nearest : null;

        if (reaction && reaction.kind === 'evade') {
            const k = reaction.contact;
            const away = Math.atan2(this.y - k.y, this.x - k.x);
            this.state = 'evading';
            this.digInOrdered = false;
            this.advance(map, away, speed * (this.type === 'artillery' ? 1.2 : 0.9) * dt);
            // Foot give ground facing the horse and firing; guns just limber up and go.
            if (this.type === 'artillery') this.facing = away;
            else {
                this.facing = away + Math.PI;
                if (fireTarget) this.volley(fireTarget, map);
            }
        } else if (reaction) {
            const k = reaction.contact;
            this.target = k.c;
            this.facing = Math.atan2(k.y - this.y, k.x - this.x);
            if (fighters.length) {
                // Locked together: the unit goes where its men are fighting.
                this.state = 'melee';
                let mx = 0, my = 0;
                for (const d of this.ranks) { mx += d.x; my += d.y; }
                const t = Math.min(1, dt * 2);
                this.x += (mx / this.ranks.length - this.x) * t;
                this.y += (my / this.ranks.length - this.y) * t;
                this.entrenchment = 0;
            } else {
                if (this.state !== 'charging') this.chargeRun = 0;
                this.state = 'charging';
                const step = Math.min(speed * 1.4 * dt, Math.hypot(k.x - this.x, k.y - this.y));
                this.chargeRun += step;
                this.advance(map, this.facing, step);
            }
        } else if (fighters.length) {
            // Standing to receive an attack.
            this.state = 'melee';
            this.target = fighters[0].foe.owner;
        } else if (fireTarget) {
            // --- Fighting: halt, face the enemy, exchange fire ---
            this.state = 'fighting';
            this.facing = Math.atan2(fireTarget.y - this.y, fireTarget.x - this.x);
            this.volley(fireTarget, map);
            // Being enveloped saps nerve even mid-fight.
            if (flankFactor > 0) this.morale = Math.max(0, this.morale - dt * 7 * flankFactor);
        } else {
            const offPost = this.holding && this.holdTarget && !this.path &&
                Math.hypot(this.holdTarget.x - this.x, this.holdTarget.y - this.y) >= 12;
            if (this.engaged || offPost || (this.path && this.state === 'idle')) this.resumeOrders(map);
            if (this.state === 'moving' && this.path) this.followPath(dt, map);
            else if (this.holdFacing != null) this.facing = this.holdFacing; // dress ranks
            // Slow morale recovery when out of combat; entrenched troops rally faster.
            this.morale = Math.min(100, this.morale + dt * (2 + this.entrenchment * 2));
        }
    }

    volley(contact, map) {
        this.target = contact.c;
        if (this.fireCooldown > 0) return;
        this.fireCooldown = 1.2;
        // Only the men actually in range can fire.
        const range = this.effectiveRange(map, contact.c);
        this.fireAt(contact.c, map, contact.near.filter(d => d <= range).length);
    }

    // --- Soldiers ---------------------------------------------------------------

    // Give every soldier somewhere to go: his slot, or the enemy he is fighting.
    assignGoals(dt, map) {
        const slots = this.slotWorldPositions(map);
        const ranks = this.ranks;
        // Trade places whenever that saves walking, so nobody has to push
        // through his own unit to reach a slot.
        this.swapTimer -= dt;
        if (this.swapTimer <= 0) {
            this.swapTimer = 0.12;
            const sq = (d, s) => (d.x - s.x) ** 2 + (d.y - s.y) ** 2;
            for (let i = 0; i < ranks.length; i++) {
                for (let j = i + 1; j < ranks.length; j++) {
                    const a = ranks[i], b = ranks[j];
                    if (sq(a, slots[j]) + sq(b, slots[i]) + 0.5 < sq(a, slots[i]) + sq(b, slots[j])) {
                        ranks[i] = b; ranks[j] = a;
                    }
                }
            }
        }

        const attacking = this.state === 'charging' || this.state === 'melee';
        const standing = this.state === 'idle' || this.state === 'fighting' || this.state === 'melee';
        const seeksFight = this.type !== 'artillery';
        const top = this.stats.speed * (this.state === 'moving' || standing ? 1.6 : 1.9);
        let lag = 0, extent = 0;
        for (let i = 0; i < ranks.length; i++) {
            const d = ranks[i], s = slots[i];
            const behind = Math.hypot(s.x - d.x, s.y - d.y);
            lag += behind;
            extent = Math.max(extent, Math.hypot(d.x - this.x, d.y - this.y));
            d.maxSpeed = top;
            d.goalX = s.x; d.goalY = s.y;
            d.rushing = false;
            if (!seeksFight || !d.foe || !d.foe.alive) continue;
            const reach = attacking && !this.holding ? 32
                : standing ? (d.foe.owner.type === 'cavalry' && this.type === 'infantry' ? 7 : 14) : 0;
            if (d.foeDist < reach) {
                // Close to arm's length and no further.
                d.rushing = true;
                const stop = this.stats.dotR + d.foe.owner.stats.dotR + 0.8;
                const t = Math.max(0, 1 - stop / Math.max(d.foeDist, 0.01));
                d.goalX = d.x + (d.foe.x - d.x) * t;
                d.goalY = d.y + (d.foe.y - d.y) * t;
            }
        }
        this.lag = lag / (ranks.length || 1);
        this.extent = extent;
    }

    // `exposed`: soldiers the blow falls on, if known; otherwise anyone.
    takeCasualties(amount, exposed = null) {
        // Cover, earthworks, and flanking modify how much fire actually tells.
        amount *= this.incomingMult;
        // Fractional casualties accumulate
        this._pendingCasualties = (this._pendingCasualties || 0) + amount;
        // Dug-in troops keep their composure under fire; a steady position is
        // worth a good deal of nerve.
        const moraleHit = (100 / this.stats.men) * 1.5 * (1 - this.entrenchment * 0.35);
        while (this._pendingCasualties >= 1 && this.men > 0) {
            this._pendingCasualties -= 1;
            let pool = exposed ? exposed.filter(d => d.alive) : [];
            if (!pool.length) pool = this.ranks;
            const victim = pool[Math.floor(Math.random() * pool.length)];
            victim.alive = false;
            this.ranks.splice(this.ranks.indexOf(victim), 1);
            this.men--;
            this.morale -= moraleHit;
        }
        // Entrenched men hold their ground far longer before breaking.
        const routThreshold = this.entrenchment > 0.3 ? 12 : 25;
        if (this.morale < routThreshold && this.state !== 'routing' && this.alive) {
            this.clearOrders();
            this.state = 'routing';
            this.digInOrdered = false;
            this.entrenchment = 0;
        }
        this.morale = Math.max(0, this.morale);
    }
}

// Build units from saved specs, numbering any that lack one. Each side numbers
// its infantry, cavalry and artillery separately, as the armies did.
export function createCompanies(specs) {
    const companies = [];
    for (const s of specs) if (s.number) companies.push(new Company(s.side, s.type, s.x, s.y, s.number));
    for (const s of specs) {
        if (!s.number) companies.push(new Company(s.side, s.type, s.x, s.y, nextNumber(companies, s.side, s.type)));
    }
    return companies;
}

export function nextNumber(companies, side, type) {
    const used = new Set(companies.filter(c => c.side === side && c.type === type).map(c => c.number));
    let n = 1;
    while (used.has(n)) n++;
    return n;
}

export const companySpec = c => ({ side: c.side, type: c.type, x: c.x, y: c.y, number: c.number });
