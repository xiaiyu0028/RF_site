// 國戰配隊計算（Web Worker）
// 枚舉所有五人隊伍算總戰力，再找出 k 隊角色不重複、總和最高的組合。
//
// 輸入 (postMessage):
// {
//   id,                 // 呼叫端自訂，原樣回傳
//   actors: [{ level, scarcity, category, nation, weaponName,
//              effect,      // parsed_passive_skills[該等級取 10 的倍數]
//              boost }],    // 國策倍率，乘在該角色的戰力上；沒給就是 1
//   weapon,             // 符文名稱，預設「保定」
//   restrictWeapons,    // 每隊最多一名匕首/重擊/刀劍
//   teamCount,          // 想組幾隊（通常 3）
//   topN                // 單隊排行要回傳幾名
// }
// 回傳的隊伍以 actors 陣列索引表示成員。
//
// task: 'advise' 時改算抽卡建議，另需 candidates，見 advise()。
// 戰力公式與 pages/calculator.html、cal_power/find_top_teams.py 相同：
//   等級 × 稀有度倍率 × 符文倍率 × (1 + ((1 + (攻擊%+血量%)/100) × (1 + 防禦%/100) − 1) × 0.2) / 10 + 4

const KEEP = 20000;          // 保留的候選隊伍數
const BUFFER = 1 << 16;      // 暫存區大小，滿了就修剪
const NODE_LIMIT = 2e7;       // 搜尋步數上限，超過就停下並標示為近似值
const RARITY_MULT = { R: 1.0, SR: 1.2, SSR: 1.4 };
const WEAPON_MULT = {
    '無符文': 1.0, '原初': 1.7, '強化': 2.1, '限定': 2.5, '高等': 5.0,
    '排名': 7.0, '庚子': 8.0, '雞腿': 9.5, '保定': 10.0
};
const RESTRICTED_WEAPONS = new Set(['匕首', '重擊', '刀劍']);

if (typeof self !== 'undefined' && typeof importScripts === 'function') {
    self.onmessage = (event) => {
        const { id } = event.data;
        try {
            const run = event.data.task === 'advise' ? advise : optimize;
            const result = run(event.data, (value) => self.postMessage({ id, type: 'progress', value }));
            self.postMessage({ id, type: 'done', result });
        } catch (error) {
            self.postMessage({ id, type: 'error', message: error.message || String(error) });
        }
    };
}

// 原始角色資料 → 計算用的數值（ah = 攻擊% + 血量%，公式中兩者相加）
function prepareActors(raw, weapon) {
    const weaponMult = WEAPON_MULT[weapon] ?? 10.0;
    const stat = (s) => ({
        ah: Number(s?.atk || 0) + Number(s?.hp || 0),
        def: Number(s?.def || 0)
    });
    const buffs = (map) => Object.entries(map || {})
        .map(([key, s]) => ({ key, ...stat(s) }))
        .filter(b => b.ah || b.def);
    return raw.map(a => {
        const self = stat(a.effect?.self);
        return {
            boost: a.boost ?? 1,
            base: a.level * (RARITY_MULT[a.scarcity] || 1.0) * weaponMult / 10,
            selfAh: self.ah,
            selfDef: self.def,
            category: a.category,
            nation: a.nation,
            restricted: RESTRICTED_WEAPONS.has(a.weaponName),
            catBuff: buffs(a.effect?.category),
            natBuff: buffs(a.effect?.nation)
        };
    });
}

// 建立計分模型：預先算好兩兩加成，之後每隊只要查表相加
function createModel(rawActors, weapon, restrictWeapons) {
    const actors = prepareActors(rawActors, weapon);
    const n = actors.length;
    if (n > 127) throw new Error('角色數超過 127，隊伍編碼會溢位');

    // P[i*n+j]：i 對 j 的加成（i 的職業/陣營被動是否命中 j）
    const pAh = new Float64Array(n * n);
    const pDef = new Float64Array(n * n);
    for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
            let ah = 0, def = 0;
            for (const b of actors[i].catBuff) if (b.key === actors[j].category) { ah += b.ah; def += b.def; }
            for (const b of actors[i].natBuff) if (b.key === actors[j].nation) { ah += b.ah; def += b.def; }
            pAh[i * n + j] = ah;
            pDef[i * n + j] = def;
        }
    }
    const base = Float64Array.from(actors, a => a.base);
    const boost = Float64Array.from(actors, a => a.boost);
    const selfAh = Float64Array.from(actors, a => a.selfAh);
    const selfDef = Float64Array.from(actors, a => a.selfDef);
    const restricted = Uint8Array.from(actors, a => (restrictWeapons && a.restricted ? 1 : 0));

    const memberPowers = (t) => t.map(j => {
        let ah = selfAh[j], def = selfDef[j];
        for (const i of t) { ah += pAh[i * n + j]; def += pDef[i * n + j]; }
        return (base[j] * (1 + ((1 + ah / 100) * (1 + def / 100) - 1) * 0.2) + 4) * boost[j];
    });
    // 供 enumerateTeams 直接計算：戰力 = flat + scale × (ah 加總) × (def 加總)，已把自身加成併入 selfAh / selfDef
    return {
        n, restricted, memberPowers,
        flat: base.map((x, i) => (x * 0.8 + 4) * boost[i]),
        scale: base.map((x, i) => x * 0.2 * boost[i]),
        ownAh: selfAh.map((x, i) => 1 + (x + pAh[i * n + i]) / 100),
        ownDef: selfDef.map((x, i) => 1 + (x + pDef[i * n + i]) / 100),
        pairAh: pAh.map(x => x / 100),
        pairDef: pDef.map(x => x / 100)
    };
}

// 枚舉成員都在 pool（索引陣列）裡的合法隊伍；fixed >= 0 時每隊必含該角色。
// value = 戰力 − 成員價格；只有 value >= gate.min 的隊伍才呼叫 visit(team, score, value)，
// visit 可以隨時調高 gate.min。team 是重複使用的陣列，要保存請自行複製。
// 這是最耗時的部分：前 4 人的加總先算好，最內層只補上第 5 人的影響。
function enumerateTeams(model, pool, fixed, price, gate, visit, onProgress = () => {}) {
    const { n, restricted, flat, scale, ownAh, ownDef, pairAh, pairDef } = model;
    const m = pool.length;
    const free = fixed >= 0 ? 4 : 5;     // 要從 pool 選的人數
    const last = free - 1;
    const team = new Int32Array(5);
    if (fixed >= 0) team[4] = fixed;
    const stats = { total: 0, maxScore: -Infinity, maxValue: -Infinity };
    const prefix = fixed >= 0 ? [0, 1, 2, 4] : [0, 1, 2, 3];

    function leaf(start, count) {
        const a = team[prefix[0]], b = team[prefix[1]], c = team[prefix[2]], d = team[prefix[3]];
        const an = a * n, bn = b * n, cn = c * n, dn = d * n;
        const aA = ownAh[a] + pairAh[bn + a] + pairAh[cn + a] + pairAh[dn + a];
        const bA = ownAh[b] + pairAh[an + b] + pairAh[cn + b] + pairAh[dn + b];
        const cA = ownAh[c] + pairAh[an + c] + pairAh[bn + c] + pairAh[dn + c];
        const dA = ownAh[d] + pairAh[an + d] + pairAh[bn + d] + pairAh[cn + d];
        const aD = ownDef[a] + pairDef[bn + a] + pairDef[cn + a] + pairDef[dn + a];
        const bD = ownDef[b] + pairDef[an + b] + pairDef[cn + b] + pairDef[dn + b];
        const cD = ownDef[c] + pairDef[an + c] + pairDef[bn + c] + pairDef[dn + c];
        const dD = ownDef[d] + pairDef[an + d] + pairDef[bn + d] + pairDef[cn + d];
        const sa = scale[a], sb = scale[b], sc = scale[c], sd = scale[d];
        const flat4 = flat[a] + flat[b] + flat[c] + flat[d];
        const price4 = price[a] + price[b] + price[c] + price[d];
        let total = 0, maxScore = stats.maxScore, maxValue = stats.maxValue;
        for (let i = start; i < m; i++) {
            const e = pool[i];
            if (count + restricted[e] > 1) continue;
            const en = e * n;
            const s = flat4 + flat[e] +
                sa * (aA + pairAh[en + a]) * (aD + pairDef[en + a]) +
                sb * (bA + pairAh[en + b]) * (bD + pairDef[en + b]) +
                sc * (cA + pairAh[en + c]) * (cD + pairDef[en + c]) +
                sd * (dA + pairAh[en + d]) * (dD + pairDef[en + d]) +
                scale[e] * (ownAh[e] + pairAh[an + e] + pairAh[bn + e] + pairAh[cn + e] + pairAh[dn + e]) *
                    (ownDef[e] + pairDef[an + e] + pairDef[bn + e] + pairDef[cn + e] + pairDef[dn + e]);
            const v = s - price4 - price[e];
            total++;
            if (s > maxScore) maxScore = s;
            if (v > maxValue) maxValue = v;
            if (v >= gate.min) { team[last] = e; visit(team, s, v); }
        }
        stats.total += total;
        stats.maxScore = maxScore;
        stats.maxValue = maxValue;
    }
    (function rec(depth, start, count) {
        if (depth === last) { leaf(start, count); return; }
        for (let i = start; i <= m - (free - depth); i++) {
            const c = count + restricted[pool[i]];
            if (c > 1) continue;
            team[depth] = pool[i];
            rec(depth + 1, i + 1, c);
            if (depth === 0) onProgress(1 - Math.pow((m - 1 - i) / m, free));
        }
    })(0, 0, fixed >= 0 ? restricted[fixed] : 0);
    return stats;
}

const packTeam = (t) => (((t[0] * 128 + t[1]) * 128 + t[2]) * 128 + t[3]) * 128 + t[4];
function unpackTeam(id) {
    const t = [0, 0, 0, 0, 0];
    for (let x = 4; x >= 0; x--) { t[x] = id % 128; id = Math.floor(id / 128); }
    return t;
}
const priceOf = (t, price) => price[t[0]] + price[t[1]] + price[t[2]] + price[t[3]] + price[t[4]];
const isFree = (t, used) => !(used[t[0]] || used[t[1]] || used[t[2]] || used[t[3]] || used[t[4]]);
const markTeam = (t, used, value) => { for (const i of t) used[i] = value; };
const sumScore = (teams) => teams.reduce((sum, t) => sum + t.score, 0);

// 收集「戰力 − 成員價格」最高的 KEEP 隊（價格全 0 就是單純的戰力排行）
function collectTop(model, price, onProgress) {
    let values = new Float64Array(BUFFER), scores = new Float64Array(BUFFER), ids = new Float64Array(BUFFER);
    let len = 0;
    const gate = { min: -Infinity };
    const sortedOrder = () => Array.from({ length: len }, (_, i) => i).sort((x, y) => values[y] - values[x]);
    const all = Array.from({ length: model.n }, (_, i) => i);
    const { total } = enumerateTeams(model, all, -1, price, gate, (team, s, v) => {
        if (len === BUFFER) {
            // 滿了就只留前 KEEP 名，並把門檻提高到第 KEEP 名
            const order = sortedOrder().slice(0, KEEP);
            const keep = (src) => { const out = new Float64Array(BUFFER); order.forEach((o, r) => { out[r] = src[o]; }); return out; };
            values = keep(values); scores = keep(scores); ids = keep(ids);
            len = KEEP;
            gate.min = values[KEEP - 1];
            if (v < gate.min) return;
        }
        values[len] = v; scores[len] = s; ids[len] = packTeam(team); len++;
    }, onProgress);
    const list = sortedOrder().slice(0, KEEP).map(r => ({ score: scores[r], members: unpackTeam(ids[r]) }));
    return { list, total, complete: total <= KEEP };
}

// 依排序逐一挑不重複的隊伍
function pickGreedy(list, k, n) {
    const used = new Uint8Array(n);
    const picked = [];
    for (const t of list) {
        if (!isFree(t.members, used)) continue;
        markTeam(t.members, used, 1);
        picked.push(t);
        if (picked.length === k) break;
    }
    return picked;
}

// 從 list 選 k 隊互不重複、總和最高（精確解）。
// 每個角色只能用一次，把這個限制換成「角色價格」：搶手的角色價格高。
//   任何 k 隊總和 <= Σ(戰力 − 成員價格) + 全部價格總和
// 以次梯度法把右邊壓低，就能剪掉絕大多數隊伍，剩下的再做 branch & bound。
// incumbent：前一輪已找到的解，當作下界。
function solveGroups(list, k, n, startPrice, incumbent) {
    let price = Float64Array.from(startPrice || new Float64Array(n));
    let bestTeams = incumbent ? incumbent.teams : null;
    let best = incumbent && incumbent.teams ? incumbent.total : -Infinity;
    const tryPick = (sorted) => {
        const picked = pickGreedy(sorted, k, n);
        if (picked.length === k && sumScore(picked) > best) { best = sumScore(picked); bestTeams = picked; }
    };
    const byReduced = (p) => list.map(t => ({ t, v: t.score - priceOf(t.members, p) })).sort((x, y) => y.v - x.v);
    tryPick(list);

    let bestPrice = price, bestBound = Infinity, theta = 1, stall = 0;
    for (let iter = 0; iter < 200; iter++) {
        // 放寬不重複限制後的前 k 名
        const top = [];
        for (const t of list) {
            const v = t.score - priceOf(t.members, price);
            if (top.length === k && v <= top[k - 1].v) continue;
            top.push({ t, v });
            top.sort((x, y) => y.v - x.v);
            if (top.length > k) top.pop();
        }
        let bound = 0;
        for (const x of top) bound += x.v;
        for (const p of price) bound += p;
        if (bound < bestBound - 1e-6) { bestBound = bound; bestPrice = price; stall = 0; }
        else if (++stall >= 8) { theta /= 2; stall = 0; price = bestPrice; }
        if (iter % 20 === 19) tryPick(byReduced(price).map(x => x.t));
        if (bestBound <= best + 1e-6) break;

        const g = new Float64Array(n).fill(1);
        for (const x of top) for (const i of x.t.members) g[i]--;
        let norm = 0;
        for (let i = 0; i < n; i++) if (g[i] < 0 || price[i] > 0) norm += g[i] * g[i];
        if (!norm) break;
        const target = best > 0 ? best : bestBound * 0.95;
        const step = theta * Math.max(bound - target, 1e-3) / norm;
        price = price.map((p, i) => Math.max(0, p - step * g[i]));
    }

    const sorted = byReduced(bestPrice);
    tryPick(sorted.map(x => x.t));
    const priceSum = bestPrice.reduce((x, y) => x + y, 0);
    const used = new Uint8Array(n);
    const stack = [];
    let nodes = 0;
    (function rec(start, reduced, left) {
        if (left === 0) {
            const total = sumScore(stack);
            if (total > best) { best = total; bestTeams = stack.slice(); }
            return;
        }
        for (let r = start; r < sorted.length; r++) {
            if (priceSum + reduced + sorted[r].v * left <= best + 1e-9 || ++nodes > NODE_LIMIT) return;
            const { t, v } = sorted[r];
            if (!isFree(t.members, used)) continue;
            markTeam(t.members, used, 1);
            stack.push(t);
            rec(r + 1, reduced + v, left - 1);
            stack.pop();
            markTeam(t.members, used, 0);
        }
    })(0, 0, k);
    return { teams: bestTeams, total: best, price: bestPrice, finished: nodes <= NODE_LIMIT };
}

// 同一個 worker 先算配隊再算抽卡建議時，沿用同一份基準結果
let lastBase = null;
function solveBase(actors, weapon, restrictWeapons, teamCount, onProgress) {
    const key = JSON.stringify([actors, weapon, restrictWeapons, teamCount]);
    if (!lastBase || lastBase.key !== key) {
        const model = createModel(actors, weapon, restrictWeapons);
        lastBase = { key, model, base: solveRoster(model, teamCount, onProgress) };
    }
    return lastBase;
}

function optimize({ actors, weapon = '保定', restrictWeapons = true, teamCount = 3, topN = 5 }, onProgress = () => {}) {
    if (actors.length < 5) return { totalTeams: 0, top: [], groups: null };
    const { model, base } = solveBase(actors, weapon, restrictWeapons, teamCount, onProgress);
    const { byScore, totalTeams, k, best, exact } = base;
    const describe = (t, rank) => ({ rank, score: t.score, members: t.members, powers: model.memberPowers(t.members) });
    const top = byScore.slice(0, topN).map((t, i) => describe(t, i + 1));
    if (!best) return { totalTeams, top, groups: null };

    // 對照組：先挑最強的一隊，再從剩下的角色挑最強的
    const noPrice = new Float64Array(model.n);
    const greedy = [byScore[0]];
    const used = new Uint8Array(model.n);
    markTeam(byScore[0].members, used, 1);
    while (greedy.length < k) {
        const pool = [];
        for (let i = 0; i < model.n; i++) if (!used[i]) pool.push(i);
        let next = null;
        const gate = { min: -Infinity };
        enumerateTeams(model, pool, -1, noPrice, gate, (team, s) => {
            if (next && s <= next.score) return;
            next = { score: s, members: Array.from(team) };
            gate.min = s;
        });
        if (!next) break;
        markTeam(next.members, used, 1);
        greedy.push(next);
    }

    // 單隊排名 = 戰力更高的隊伍數 + 1；排在候選清單外的才需要重數
    const teams = best.teams.slice().sort((x, y) => y.score - x.score);
    const cutoff = base.scoresComplete ? -Infinity : byScore[byScore.length - 1].score;
    const ranks = new Map();
    const outside = [];
    for (const t of [...teams, ...greedy]) {
        if (t.score >= cutoff) ranks.set(t, 1 + byScore.filter(x => x.score > t.score + 1e-9).length);
        else { ranks.set(t, 1); outside.push(t); }
    }
    if (outside.length) {
        const all = Array.from({ length: model.n }, (_, i) => i);
        const counts = new Array(outside.length).fill(1);
        enumerateTeams(model, all, -1, noPrice, { min: Math.min(...outside.map(t => t.score)) }, (team, s) => {
            for (let i = 0; i < outside.length; i++) if (s > outside[i].score + 1e-9) counts[i]++;
        });
        outside.forEach((t, i) => ranks.set(t, counts[i]));
    }

    return {
        totalTeams,
        top,
        groups: {
            k,
            exact,
            best: { total: best.total, teams: teams.map(t => describe(t, ranks.get(t))) },
            greedy: { total: sumScore(greedy), teams: greedy.map(t => describe(t, ranks.get(t))) }
        }
    };
}

// 算出單隊排行與 k 隊最佳；pool / price 供 advise 沿用
function solveRoster(model, teamCount, onProgress = () => {}) {
    const { n, restricted } = model;
    const first = collectTop(model, new Float64Array(n), v => onProgress(v * 0.5));
    const base = {
        byScore: first.list, totalTeams: first.total, scoresComplete: first.complete,
        k: 1, best: null, exact: true, pool: first.list
    };
    if (!first.total) return base;

    // 能組幾隊：每隊最多一名受限武器，其餘位置要由不受限的角色補滿
    const limited = restricted.reduce((x, y) => x + y, 0);
    let k = teamCount;
    while (k > 1 && Math.min(limited, k) + (n - limited) < 5 * k) k--;
    base.k = k;
    if (k < 2) return base;

    let list = first.list;
    let price = new Float64Array(n);
    let cut = -Infinity;  // 沒收進 list 的隊伍，「戰力 − 價格」都不超過這個值
    let found = solveGroups(list, k, n);
    base.exact = first.complete && found.finished;
    if (first.complete) price = found.price;
    // 候選有截斷時，改依「扣掉價格後」的排名補收，直到能證明沒收到的隊伍不可能更好。
    // 各輪候選要累積：只留最新一批的話價格會來回震盪，甚至湊不出 k 隊。
    const known = new Set(first.complete ? [] : list.map(t => packTeam(t.members)));
    for (let round = 0; round < 8 && !first.complete && !base.exact; round++) {
        price = found.price;
        const more = collectTop(model, price, v => onProgress(0.5 + v * 0.5)).list;
        const value = (t) => t.score - priceOf(t.members, price);
        const highest = value(more[0]);
        cut = value(more[more.length - 1]);
        list = list.concat(more.filter(t => {
            const id = packTeam(t.members);
            return !known.has(id) && known.add(id);
        }));
        found = solveGroups(list, k, n, price, found);
        const missed = cut + (k - 1) * highest + price.reduce((x, y) => x + y, 0);
        base.exact = found.finished && missed <= found.total + 1e-6;
    }
    base.best = found.teams ? { teams: found.teams, total: found.total } : null;
    base.pool = list;
    base.price = price;
    base.cut = cut;
    return base;
}

// 抽卡建議：逐一把候選角色加入（或把已持有角色升到更高上限）後，重算單隊與多隊最佳。
// candidates: [{ index, variants: { 名稱: actor } }]
//   index = 已持有角色在 actors 的索引，未持有為 -1；variants 為要試算的版本（例如 next / full）
// 回傳 gains[i][名稱] = { single, multi, exact }，single / multi 為比現況多出的戰力。
function advise({ actors, candidates, weapon = '保定', restrictWeapons = true, teamCount = 3 }, onProgress = () => {}) {
    const totals = (r) => {
        const single = r.byScore.length ? r.byScore[0].score : 0;
        return { single, multi: r.best ? r.best.total : single };
    };
    const solveActors = (list) => solveRoster(createModel(list, weapon, restrictWeapons), teamCount);
    const { base } = solveBase(actors, weapon, restrictWeapons, teamCount);
    const now = totals(base);
    // 已湊滿 teamCount 隊才能沿用 base；人數不足時多一名角色可能多出一隊，要整份重算（人少，很快）
    const reusable = base.best && base.k === teamCount && teamCount === 3;
    let price, priceSum, pool;
    if (reusable) {
        price = Float64Array.from([...base.price, 0]);  // 最後一格留給新角色
        priceSum = price.reduce((x, y) => x + y, 0);
        pool = base.pool.map(t => ({ ...t, v: t.score - priceOf(t.members, price) })).sort((x, y) => y.v - x.v);
    }

    const jobs = candidates.reduce((sum, c) => sum + Object.keys(c.variants).length, 0);
    let done = 0;
    const gains = candidates.map(({ index, variants }) => {
        const out = {};
        for (const [name, actor] of Object.entries(variants)) {
            const roster = actors.slice();
            const x = index >= 0 ? index : roster.length;
            roster[x] = actor;
            out[name] = (reusable && withActor(roster, x)) || recompute(roster);
            onProgress(++done / jobs);
        }
        return out;
    });
    return { baseSingle: now.single, baseMulti: now.multi, gains };

    function recompute(roster) {
        const r = solveActors(roster);
        const t = totals(r);
        return { single: Math.max(0, t.single - now.single), multi: Math.max(0, t.multi - now.multi), exact: r.exact };
    }

    // 只有含 x 的隊伍會改變：枚舉這些隊伍，另外兩隊從 base 的候選清單挑。
    // 清單截斷而無法證明是最佳時回傳 null，由呼叫端整份重算。
    function withActor(roster, x) {
        const model = createModel(roster, weapon, restrictWeapons);
        const rest = pool.filter(t => !t.members.includes(x));
        if (!rest.length) return null;
        const others = [];
        for (let i = 0; i < model.n; i++) if (i !== x) others.push(i);

        let best = now.multi;
        const mine = [];
        const gate = { min: best - priceSum - 2 * rest[0].v };
        const stats = enumerateTeams(model, others, x, price, gate, (team, s, v) => {
            mine.push({ score: s, v, members: Array.from(team) });
        });
        const single = Math.max(now.single, stats.maxScore);
        mine.sort((p, q) => q.v - p.v);

        const used = new Uint8Array(model.n);
        let nodes = 0;
        for (const t of mine) {
            if (nodes > NODE_LIMIT) break;
            if (priceSum + t.v + 2 * rest[0].v <= best + 1e-9) break;
            markTeam(t.members, used, 1);
            for (let r = 0; r < rest.length; r++) {
                const a = rest[r];
                if (priceSum + t.v + 2 * a.v <= best + 1e-9) break;
                if (!isFree(a.members, used)) continue;
                markTeam(a.members, used, 1);
                for (let q = r + 1; q < rest.length; q++) {
                    const b = rest[q];
                    if (priceSum + t.v + a.v + b.v <= best + 1e-9 || ++nodes > NODE_LIMIT) break;
                    if (isFree(b.members, used)) best = Math.max(best, t.score + a.score + b.score);
                }
                markTeam(a.members, used, 0);
            }
            markTeam(t.members, used, 0);
        }
        if (priceSum + stats.maxValue + rest[0].v + base.cut > best + 1e-6) return null;
        return { single: single - now.single, multi: best - now.multi, exact: base.exact && nodes <= NODE_LIMIT };
    }
}

if (typeof module !== 'undefined') module.exports = { optimize, advise };
