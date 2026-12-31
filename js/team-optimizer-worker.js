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
//   tolerance           // 總和和最佳解差多少以內就可以停，沒給就是求到最佳
// }
// 回傳的隊伍以 actors 陣列索引表示成員。
//
// task: 'advise' 時改算抽卡建議，另需 candidates，見 advise()。
// task: 'runes' 時改用玩家持有的符文分配，另需 runes，見 optimizeRunes()。
// task: 'buyRune' 時試算多一把符文的提升，見 adviseRunes()。
// task: 'simulate' 時模擬抽卡，見 simulatePulls()。
// 戰力公式與 pages/calculator.html、cal_power/find_top_teams.py 相同：
//   等級 × 稀有度倍率 × 符文倍率 × (1 + ((1 + (攻擊%+血量%)/100) × (1 + 防禦%/100) − 1) × 0.2) / 10 + 4
// 遊戲顯示的隊伍戰力是每個角色先四捨五入再加總，回傳的 powers / score 也是這樣算（rawPowers 是原始值）；
// 搜尋過程用未四捨五入的值。

const KEEP = 20000;          // 保留的候選隊伍數
const BUFFER = 1 << 16;      // 暫存區大小，滿了就修剪
const SIM_ACTORS = 34;        // 模擬抽卡時只拿基礎戰力最高的這些人來配隊
const SIM_KEEP = 3000;        // 模擬抽卡時保留的候選隊伍數
const SIM_NODE_LIMIT = 1e5;
const NODE_LIMIT = 2e7;       // 搜尋步數上限，超過就停下並標示為近似值
const DRAFT_NODE_LIMIT = 1e5;  // 候選還不完整、又湊不出 k 隊時的上限，早點去補收候選
const RUNE_NODE_LIMIT = 3e6;  // 符文有限時每一步較慢，上限也較低
const ROUNDING_SLACK = 5;     // 四捨五入最多讓兩隊的差距改變 5（每人 0.5 × 5 人 × 2 隊）
const EXACT = 1e-6;           // 差距在這以內就當作一樣好；呼叫端可用 tolerance 放寬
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
            const run = { advise, runes: optimizeRunes, buyRune: adviseRunes, simulate: simulatePulls }[event.data.task] || optimize;
            const result = run(event.data, (value, partial) => self.postMessage({ id, type: 'progress', value, partial }));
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
        cap: new Float64Array(n).fill(1),  // 每個角色只能用一次
        reduced: (t, price) => t.score - priceOf(t.members, price),
        usesOf: (t) => t.members,
        total: sumScore,
        toTeam: (members, score) => ({ score, members }),
        flat: base.map((x, i) => (x * 0.8 + 4) * boost[i]),
        scale: base.map((x, i) => x * 0.2 * boost[i]),
        ownAh: selfAh.map((x, i) => 1 + (x + pAh[i * n + i]) / 100),
        ownDef: selfDef.map((x, i) => 1 + (x + pDef[i * n + i]) / 100),
        pairAh: pAh.map(x => x / 100),
        pairDef: pDef.map(x => x / 100)
    };
}

// 符文有限時的計分模型。隊伍加成只跟成員有關，所以每個人的戰力 = coef × 符文倍率 + 4 × 國策倍率，
// 符文怎麼分配可以事後再決定。
// runes = { fallback: { 屬性: 倍率 }, held: [{ type, mult, count }] }
//   fallback 是刷得到、不限量的符文；held 是數量有限的符文，同屬性才能用。
// 把每種 held 符文也當成要付「價格」的資源，排在角色後面：資源 n + s = held[s]，上限是持有數。
function createRuneModel(rawActors, runes, restrictWeapons) {
    const model = createModel(rawActors, '無符文', restrictWeapons);
    const { n, ownAh, ownDef, pairAh, pairDef } = model;
    const boost = rawActors.map(a => a.boost ?? 1);
    const held = runes.held;
    const fallback = rawActors.map(a => runes.fallback[a.weaponName] ?? 1);
    // 每個角色可用的符文，倍率高的在前；slot = -1 是不限量的那種
    const options = rawActors.map((a, i) => [
        ...held.map((r, s) => ({ slot: s, mult: r.mult, type: r.type }))
            .filter(r => r.type === a.weaponName && r.mult > fallback[i] && held[r.slot].count > 0),
        { slot: -1, mult: fallback[i] }
    ].sort((x, y) => y.mult - x.mult));
    const flat = model.flat.map((x, i) => x - 4 * boost[i]);
    const constant = Float64Array.from(boost, x => 4 * x);

    const coefOf = (t) => t.map(j => {
        let ah = ownAh[j], def = ownDef[j];
        for (const i of t) if (i !== j) { ah += pairAh[i * n + j]; def += pairDef[i * n + j]; }
        return flat[j] + model.scale[j] * ah * def;
    });
    const toTeam = (members) => {
        const coef = coefOf(members);
        return { members, coef, constant: members.reduce((sum, j) => sum + constant[j], 0) };
    };
    // 單看一隊、扣掉符文價格後的最佳分配；同一種符文在隊內也不能超過持有數。
    // 調整價格時會呼叫上千萬次，所以用固定的陣列、不配置記憶體。
    const optionMult = options.map(list => Float64Array.from(list, o => o.mult));
    const optionSlot = options.map(list => Int32Array.from(list, o => o.slot));
    const count = Int32Array.from(held, r => r.count);
    const usage = new Int32Array(held.length);
    const chosen = [0, 0, 0, 0, 0];
    // 上界已經不超過 floor 時不必細算，直接回傳上界
    function pick(t, price, floor = -Infinity) {
        const { members, coef } = t;
        let value = t.constant, over = false;
        for (let x = 0; x < 5; x++) {
            const mults = optionMult[members[x]], slots = optionSlot[members[x]], c = coef[x];
            let best = -Infinity, slot = -1;
            for (let o = 0; o < mults.length; o++) {
                const s = slots[o];
                const v = s < 0 ? c * mults[o] : c * mults[o] - price[n + s];
                if (v > best) { best = v; slot = s; }
            }
            chosen[x] = slot;
            value += best;
            if (slot >= 0 && ++usage[slot] > count[slot]) over = true;
        }
        for (let x = 0; x < 5; x++) if (chosen[x] >= 0) usage[chosen[x]] = 0;
        if (!over || value <= floor) return value;
        // 有人搶同一種符文：符文只能給同屬性的人，所以只要重排該屬性的成員，其他人不受影響
        for (let first = 0; first < 5; first++) {
            const type = types[members[first]];
            let size = 0, conflict = false, earlier = false;
            for (let x = 0; x < 5; x++) {
                if (types[members[x]] !== type) continue;
                if (x < first) { earlier = true; break; }
                group[size++] = x;
                for (let y = 0; y < size - 1; y++) if (chosen[x] >= 0 && chosen[group[y]] === chosen[x]) conflict = true;
            }
            if (earlier || !conflict) continue;
            for (let g = 0; g < size; g++) {
                const x = group[g];
                value -= coef[x] * multOf(members[x], chosen[x]) - (chosen[x] < 0 ? 0 : price[n + chosen[x]]);
            }
            groupBest = -Infinity;
            assign(0, size, 0, t, price);
            value += groupBest;
            for (let g = 0; g < size; g++) chosen[group[g]] = bestSlots[g];
        }
        return value;
    }
    const types = rawActors.map(a => a.weaponName);
    const group = new Int32Array(5), trySlots = new Int32Array(5), bestSlots = new Int32Array(5);
    let groupBest = 0;
    const multOf = (j, slot) => (slot < 0 ? fallback[j] : held[slot].mult);
    function assign(g, size, sum, t, price) {
        if (g === size) {
            if (sum > groupBest) { groupBest = sum; for (let i = 0; i < size; i++) bestSlots[i] = trySlots[i]; }
            return;
        }
        const x = group[g], mults = optionMult[t.members[x]], slots = optionSlot[t.members[x]];
        for (let o = 0; o < mults.length; o++) {
            const s = slots[o];
            if (s >= 0 && usage[s] >= count[s]) continue;
            if (s >= 0) usage[s]++;
            trySlots[g] = s;
            assign(g + 1, size, sum + t.coef[x] * mults[o] - (s < 0 ? 0 : price[n + s]), t, price);
            if (s >= 0) usage[s]--;
        }
    }
    // 多隊共用符文時的實際分配：同屬性的人依 coef 由高到低拿倍率最高的，就是最佳解
    function assignRunes(teams, counts = held.map(r => r.count)) {
        const left = counts.slice();
        const slots = teams.map(() => [-1, -1, -1, -1, -1]);
        let total = 0;
        const wanting = [];
        teams.forEach((t, a) => {
            total += t.constant;
            for (let x = 0; x < 5; x++) {
                const list = options[t.members[x]];
                if (list.length === 1) total += t.coef[x] * list[0].mult;
                else wanting.push({ a, x, coef: t.coef[x], list });
            }
        });
        wanting.sort((p, q) => q.coef - p.coef);
        for (const { a, x, coef, list } of wanting) {
            const o = list.find(item => item.slot < 0 || left[item.slot] > 0);
            if (o.slot >= 0) left[o.slot]--;
            slots[a][x] = o.slot;
            total += coef * o.mult;
        }
        return { total, slots, left };
    }
    return {
        ...model, flat, constant, options, fallback, held, toTeam, assignRunes,
        cap: Float64Array.from([...model.cap, ...held.map(r => r.count)]),
        reduced: (t, price, floor = -Infinity) => {
            const p = priceOf(t.members, price);
            return pick(t, price, floor + p) - p;
        },
        usesOf: (t, price) => {
            pick(t, price);
            return [...t.members, ...chosen.filter(slot => slot >= 0).map(slot => n + slot)];
        },
        total: (teams) => assignRunes(teams).total
    };
}

// 枚舉成員都在 pool（索引陣列）裡的合法隊伍；fixed >= 0 時每隊必含該角色。
// value = 戰力 − 成員價格；只有 value >= gate.min 的隊伍才呼叫 visit(team, score, value)，
// visit 可以隨時調高 gate.min。team 是重複使用的陣列，要保存請自行複製。
// 符文有限的模型（model.options）改以「每人各自選最划算的符文」計分，是實際值的上界。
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
    // 符文有限時：戰力 = coef × 倍率，每人取「coef × 倍率 − 符文價格」最高的一種。
    // 選項攤平成一條陣列，角色 j 的選項在 from[j] 到 from[j + 1] 之間
    const { options, constant } = model;
    const from = new Int32Array(n + 1);
    if (options) options.forEach((list, j) => { from[j + 1] = from[j] + list.length; });
    const mult = new Float64Array(from[n]), cost = new Float64Array(from[n]);
    if (options) options.forEach((list, j) => list.forEach((o, x) => {
        mult[from[j] + x] = o.mult;
        cost[from[j] + x] = o.slot < 0 ? 0 : price[n + o.slot];
    }));
    const four = new Int32Array(4), ah = new Float64Array(4), def = new Float64Array(4);
    function runeLeaf(start, count) {
        let fixedPart = 0;
        for (let x = 0; x < 4; x++) four[x] = team[prefix[x]];
        for (let x = 0; x < 4; x++) {
            const j = four[x];
            let sumAh = ownAh[j], sumDef = ownDef[j];
            for (let y = 0; y < 4; y++) {
                if (y === x) continue;
                sumAh += pairAh[four[y] * n + j]; sumDef += pairDef[four[y] * n + j];
            }
            ah[x] = sumAh; def[x] = sumDef;
            fixedPart += constant[j] - price[j];
        }
        let total = 0, maxValue = stats.maxValue;
        for (let i = start; i < m; i++) {
            const e = pool[i];
            if (count + restricted[e] > 1) continue;
            const en = e * n;
            let v = fixedPart + constant[e] - price[e];
            let eAh = ownAh[e], eDef = ownDef[e];
            for (let x = 0; x < 5; x++) {
                let j, coef;
                if (x < 4) {
                    j = four[x];
                    coef = flat[j] + scale[j] * (ah[x] + pairAh[en + j]) * (def[x] + pairDef[en + j]);
                    eAh += pairAh[j * n + e]; eDef += pairDef[j * n + e];
                } else {
                    j = e;
                    coef = flat[e] + scale[e] * eAh * eDef;
                }
                let o = from[j];
                let top = coef * mult[o] - cost[o];
                for (o++; o < from[j + 1]; o++) {
                    const w = coef * mult[o] - cost[o];
                    if (w > top) top = w;
                }
                v += top;
            }
            total++;
            if (v > maxValue) maxValue = v;
            if (v >= gate.min) { team[last] = e; visit(team, v, v); }
        }
        stats.total += total;
        stats.maxValue = maxValue;
    }
    const finish = options ? runeLeaf : leaf;
    (function rec(depth, start, count) {
        if (depth === last) { finish(start, count); return; }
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
const priceTotal = (price, cap) => price.reduce((sum, p, i) => sum + p * cap[i], 0);
const sumScore = (teams) => teams.reduce((sum, t) => sum + t.score, 0);

// 收集「戰力 − 成員價格」最高的 KEEP 隊（價格全 0 就是單純的戰力排行）
function collectTop(model, price, onProgress) {
    if (model.keep) return collectQuick(model, price);
    let values = new Float64Array(BUFFER), scores = new Float64Array(BUFFER), ids = new Float64Array(BUFFER);
    let len = 0;
    const gate = { min: -Infinity };
    const sortedOrder = () => Array.from({ length: len }, (_, i) => i).sort((x, y) => values[y] - values[x]);
    const all = Array.from({ length: model.n }, (_, i) => i);
    const { total } = enumerateTeams(model, all, -1, price, gate, (team, s, v) => {
        if (model.options) {
            // 枚舉給的是上界，換成考慮隊內符文數量的值
            v = model.reduced(model.toTeam(Array.from(team)), price, gate.min);
            if (v < gate.min) return;
        }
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
    const list = sortedOrder().slice(0, KEEP).map(r => model.toTeam(unpackTeam(ids[r]), scores[r]));
    return { list, total, complete: total <= KEEP };
}

// 模擬抽卡用的 collectTop：緩衝區小、門檻拉得快，只排序最後留下來的隊伍
function collectQuick(model, price) {
    const { keep } = model;
    const size = keep * 3;
    const values = new Float64Array(size), scores = new Float64Array(size), ids = new Float64Array(size);
    let len = 0;
    const gate = { min: -Infinity };
    const trim = () => {
        if (len <= keep) return;
        const min = values.slice(0, len).sort()[len - keep];
        let to = 0;
        for (let i = 0; i < len; i++) {
            if (values[i] < min || to === keep) continue;
            values[to] = values[i]; scores[to] = scores[i]; ids[to] = ids[i]; to++;
        }
        len = to;
        gate.min = min;
    };
    const all = Array.from({ length: model.n }, (_, i) => i);
    const { total } = enumerateTeams(model, all, -1, price, gate, (team, s, v) => {
        if (len === size) { trim(); if (v < gate.min) return; }
        values[len] = v; scores[len] = s; ids[len] = packTeam(team); len++;
    });
    trim();
    const list = Array.from({ length: len }, (_, i) => i).sort((x, y) => values[y] - values[x])
        .map(i => model.toTeam(unpackTeam(ids[i]), scores[i]));
    return { list, total, complete: total <= keep };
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
// 符文有限時，符文也是同樣處理的資源（model.cap 是各資源的數量）。
// incumbent：已知的解，當作下界。draft：候選還不完整，之後會再補收。
function solveGroups(model, list, k, startPrice, incumbent, draft = false) {
    const { n, cap } = model;
    const size = cap.length;
    const slack = model.tolerance || 0;
    const fullLimit = model.keep ? SIM_NODE_LIMIT : model.options ? RUNE_NODE_LIMIT : NODE_LIMIT;
    let price = Float64Array.from(startPrice || new Float64Array(size));
    let bestTeams = incumbent ? incumbent.teams : null;
    let best = incumbent && incumbent.teams ? incumbent.total : -Infinity;
    const tryPick = (sorted) => {
        const picked = pickGreedy(sorted, k, n);
        if (picked.length < k) return;
        const total = model.total(picked);
        if (total > best) { best = total; bestTeams = picked; }
    };
    const byReduced = (p) => list.map(t => ({ t, v: model.reduced(t, p) })).sort((x, y) => y.v - x.v);
    tryPick(list);

    let bestPrice = price, bestBound = Infinity, theta = 1, stall = 0;
    const values = model.options || model.keep ? new Float64Array(list.length) : null;
    for (let iter = 0; iter < 200; iter++) {
        // 放寬不重複限制後的前 k 名
        const top = [];
        for (let r = 0; r < list.length; r++) {
            const t = list[r];
            const v = model.reduced(t, price, top.length === k ? top[k - 1].v : -Infinity);
            if (values) values[r] = v;
            if (top.length === k && v <= top[k - 1].v) continue;
            top.push({ t, v });
            top.sort((x, y) => y.v - x.v);
            if (top.length > k) top.pop();
        }
        let bound = 0;
        for (const x of top) bound += x.v;
        bound += priceTotal(price, cap);
        // 符文有限（計分較慢）或模擬抽卡（要算很多次）時，隨時淘汰「就算搭配最好的 k − 1 隊也贏不了目前解」的隊伍
        if (values && iter % 4 === 3) {
            const need = best + slack + 1e-9 - priceTotal(price, cap) - (k - 1) * top[0].v;
            list = list.filter((_, r) => values[r] > need);
            if (list.length < k) return { teams: bestTeams, total: best, price: bound < bestBound ? price : bestPrice, finished: true };
        }
        if (bound < bestBound - 1e-6) { bestBound = bound; bestPrice = price; stall = 0; }
        else if (++stall >= 8) { theta /= 2; stall = 0; price = bestPrice; }
        if (iter % 20 === 19) tryPick(byReduced(price).map(x => x.t));
        if (bestBound <= best + slack + EXACT) break;

        const g = Float64Array.from(cap);
        for (const x of top) for (const i of model.usesOf(x.t, price)) g[i]--;
        let norm = 0;
        for (let i = 0; i < size; i++) if (g[i] < 0 || price[i] > 0) norm += g[i] * g[i];
        if (!norm) break;
        const target = best > 0 ? best : bestBound * 0.95;
        const step = theta * Math.max(bound - target, 1e-3) / norm;
        price = price.map((p, i) => Math.max(0, p - step * g[i]));
    }

    const sorted = byReduced(bestPrice);
    tryPick(sorted.map(x => x.t));
    const priceSum = priceTotal(bestPrice, cap);
    const nodeLimit = draft && !bestTeams ? Math.min(fullLimit, DRAFT_NODE_LIMIT) : fullLimit;
    const used = new Uint8Array(n);
    const stack = [];
    let nodes = 0;
    (function rec(start, reduced, left) {
        if (left === 0) {
            const total = model.total(stack);
            if (total > best) { best = total; bestTeams = stack.slice(); }
            return;
        }
        for (let r = start; r < sorted.length; r++) {
            if (priceSum + reduced + sorted[r].v * left <= best + slack + 1e-9 || ++nodes > nodeLimit) return;
            const { t, v } = sorted[r];
            if (!isFree(t.members, used)) continue;
            markTeam(t.members, used, 1);
            stack.push(t);
            rec(r + 1, reduced + v, left - 1);
            stack.pop();
            markTeam(t.members, used, 0);
        }
    })(0, 0, k);
    return { teams: bestTeams, total: best, price: bestPrice, finished: nodes <= nodeLimit };
}

// 同一個 worker 先算配隊再算抽卡建議時，沿用同一份基準結果
let lastBase = null;
function solveBase(actors, weapon, restrictWeapons, teamCount, onProgress, tolerance = 0) {
    const key = JSON.stringify([actors, weapon, restrictWeapons, teamCount, tolerance]);
    if (!lastBase || lastBase.key !== key) {
        const model = { ...createModel(actors, weapon, restrictWeapons), tolerance };
        lastBase = { key, model, base: solveRoster(model, teamCount, onProgress) };
    }
    return lastBase;
}

// 1e-9：避免剛好 .5 的值因為浮點誤差被捨去
const roundPower = (x) => Math.round(x + 1e-9);
function roundTeam(members, rawPowers) {
    const powers = rawPowers.map(roundPower);
    return { score: powers.reduce((x, y) => x + y, 0), members, powers, rawPowers };
}

// 四捨五入可能讓很接近的隊伍換順序，所以把差距內的都換算後再挑。teams 要由高到低排好
function pickStrongest(teams, describe) {
    return teams.filter(t => t.score >= teams[0].score - ROUNDING_SLACK).map(describe)
        .reduce((x, y) => (y.score > x.score ? y : x));
}

function optimize({ actors, weapon = '保定', restrictWeapons = true, teamCount = 3, tolerance = 0 }, onProgress = () => {}) {
    if (actors.length < 5) return { totalTeams: 0, top: [], groups: null };
    const { model, base } = solveBase(actors, weapon, restrictWeapons, teamCount, onProgress, tolerance);
    const { byScore, totalTeams, k, best, exact } = base;
    const describe = (t) => roundTeam(t.members, model.memberPowers(t.members));
    const top = byScore.length ? [pickStrongest(byScore, describe)] : [];
    if (!best) return { totalTeams, top, groups: null };

    return {
        totalTeams,
        top,
        groups: compareGroups(k, exact, best.teams.map(describe), [top[0], ...solveRest(actors, top[0].members, k,
            (rest) => ({ ...createModel(rest, weapon, restrictWeapons), tolerance }),
            (rest, team) => roundTeam(team.members, rest.memberPowers(team.members)))])
    };
}

// 最強的一隊先固定，剩下的角色再組 k − 1 隊總和最高的組合
function solveRest(actors, taken, k, makeModel, describe) {
    const index = actors.map((_, i) => i).filter(i => !taken.includes(i));
    const model = makeModel(index.map(i => actors[i]));
    const { best, byScore } = solveRoster(model, k - 1);
    return describeAll(best ? best.teams : byScore.slice(0, 1));

    function describeAll(teams) {
        const slots = model.assignRunes ? model.assignRunes(teams).slots : [];
        return teams.map((t, i) => describe(model, t, slots[i]))
            .map(t => ({ ...t, members: t.members.map(i => index[i]) }));
    }
}

// best：k 隊總和最高；strongestFirst：最強的一隊固定，其餘再配。四捨五入後後者反而較高時，兩者相同
function compareGroups(k, exact, bestTeams, strongestFirstTeams) {
    const group = (teams) => ({ total: sumScore(teams), teams: teams.slice().sort((x, y) => y.score - x.score) });
    const best = group(bestTeams), strongestFirst = group(strongestFirstTeams);
    return { k, exact, best: strongestFirst.total > best.total ? strongestFirst : best, strongestFirst };
}

// 算出單隊排行與 k 隊最佳；pool / price 供 advise 沿用。
// startPrice：條件相近的前一次結果的價格，有給就直接從它開始收候選（不產生單隊排行）
// incumbent：已知可行的 k 隊 { teams, total }，當作下界
function solveRoster(model, teamCount, onProgress = () => {}, startPrice = null, rounds = 8, incumbent = null) {
    const { n, restricted } = model;
    const size = model.cap.length;
    const first = collectTop(model, startPrice || new Float64Array(size), v => onProgress(v * 0.5));
    const base = {
        byScore: first.list, totalTeams: first.total,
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
    let price = new Float64Array(size);
    let cut = -Infinity;  // 沒收進 list 的隊伍，「戰力 − 價格」都不超過這個值
    let found = solveGroups(model, list, k, startPrice, incumbent?.teams.length === k ? incumbent : null, !first.complete);
    base.exact = first.complete && found.finished;
    if (startPrice && !first.complete) prove(first.list, startPrice);
    if (first.complete) price = found.price;
    // 候選有截斷時，改依「扣掉價格後」的排名補收，直到能證明沒收到的隊伍不可能更好。
    // 各輪候選要累積：只留最新一批的話價格會來回震盪，甚至湊不出 k 隊。
    const known = new Set(first.complete ? [] : list.map(t => packTeam(t.members)));
    for (let round = 0; round < rounds && !first.complete && !base.exact; round++) {
        const samePrice = price.every((p, i) => p === found.price[i]);
        price = found.price;
        const more = collectTop(model, price, v => onProgress(0.5 + v * 0.5)).list;
        const added = more.filter(t => {
            const id = packTeam(t.members);
            return !known.has(id) && known.add(id);
        });
        if (samePrice && !added.length) break;  // 價格和候選都沒變，再算也一樣
        list = list.concat(added);
        found = solveGroups(model, list, k, price, found);
        prove(more, price);
    }
    base.best = found.teams ? { teams: found.teams, total: found.total } : null;
    base.pool = list;
    base.price = price;
    base.cut = cut;
    return base;

    // 用收候選時的價格，證明沒收進來的隊伍不可能組出更好的結果
    function prove(collected, usedPrice) {
        const highest = model.reduced(collected[0], usedPrice);
        cut = model.reduced(collected[collected.length - 1], usedPrice);
        const missed = cut + (k - 1) * highest + priceTotal(usedPrice, model.cap);
        base.exact = found.finished && missed <= found.total + (model.tolerance || EXACT);
    }
}

// 角色等級差很多時，戰力最高的候選全都搶同幾個人，湊不出 k 隊。先用少量候選試算，得到起始價格與可行的解
function warmStart(model, teamCount) {
    const { best, price } = solveRoster({ ...model, keep: SIM_KEEP }, teamCount, undefined, null, 3);
    return best ? { price, incumbent: best } : {};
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

// 符文有限時，和最強一隊差距在 slack 以內的隊伍，由高到低；counts 是還能用的符文數
function topRuneTeams(model, counts, slack = 0) {
    const pool = Array.from({ length: model.n }, (_, i) => i);
    const top = [];
    const gate = { min: -Infinity };
    enumerateTeams(model, pool, -1, new Float64Array(model.cap.length), gate, (team) => {
        const t = model.toTeam(Array.from(team));
        const { total, slots } = model.assignRunes([t], counts);
        if (total <= gate.min) return;
        top.push({ ...t, score: total, slots: slots[0] });
        gate.min = Math.max(gate.min, total - slack);
    });
    return top.filter(t => t.score >= gate.min).sort((x, y) => y.score - x.score);
}

// 用玩家持有的符文算單隊與多隊最佳。回傳格式同 optimize()，隊伍多了
// mults（每人分到的符文倍率）；符文在多隊之間共用。
function optimizeRunes({ actors, runes, restrictWeapons = true, teamCount = 3, tolerance = 0 }, onProgress = () => {}) {
    if (actors.length < 5) return { totalTeams: 0, top: [], groups: null };
    const model = { ...createRuneModel(actors, runes, restrictWeapons), tolerance };
    const describeIn = (from, t, slots) => {
        const mults = t.members.map((j, x) => (slots[x] < 0 ? from.fallback[j] : from.held[slots[x]].mult));
        const powers = t.coef.map((c, x) => c * mults[x] + from.constant[t.members[x]]);
        return { ...roundTeam(t.members, powers), mults };
    };
    const describe = (t, slots) => describeIn(model, t, slots);
    const near = topRuneTeams(model, model.held.map(r => r.count), ROUNDING_SLACK);
    const top = near.length ? [pickStrongest(near, t => ({ ...describe(t, t.slots), slots: t.slots }))] : [];
    onProgress(0.1);
    const start = tolerance ? warmStart(model, teamCount) : {};
    const { totalTeams, k, best, exact } = solveRoster(model, teamCount, v => onProgress(0.1 + v * 0.9), start.price, undefined, start.incumbent);
    const result = { totalTeams, top, groups: null };
    if (!best) return result;

    const { slots } = model.assignRunes(best.teams);
    // 最強的一隊先拿走符文，剩下的才給後面的隊伍
    const taken = (s) => top[0].slots.filter(slot => slot === s).length;
    const restRunes = { ...runes, held: runes.held.map((r, s) => ({ ...r, count: r.count - taken(s) })).filter(r => r.count > 0) };
    result.groups = compareGroups(k, exact, best.teams.map((t, i) => describe(t, slots[i])),
        [top[0], ...solveRest(actors, top[0].members, k, (rest) => ({ ...createRuneModel(rest, restRunes, restrictWeapons), tolerance }), describeIn)]);
    return result;
}

// 多一把 mult 倍符文時，各屬性分別能提升多少。回傳 [{ type, single, multi, exact }]
function adviseRunes({ actors, runes, mult, restrictWeapons = true, teamCount = 3, tolerance = 0 }, onProgress = () => {}) {
    const solve = (list, startPrice, known) => {
        const model = { ...createRuneModel(actors, list, restrictWeapons), tolerance };
        const single = topRuneTeams(model, model.held.map(r => r.count))[0]?.score || 0;
        // 多一把符文時，原本的配隊仍然可行，拿來當下界可以省掉大部分搜尋
        const start = known ? { price: startPrice, incumbent: { teams: known, total: model.total(known) } }
            : tolerance ? warmStart(model, teamCount) : {};
        const { best, exact, price } = solveRoster(model, teamCount, undefined, start.price, undefined, start.incumbent);
        return { single, multi: best ? best.total : single, exact, price, teams: best?.teams };
    };
    if (actors.length < 5) return [];
    const now = solve(runes);
    const n = actors.length;
    // 原本沒有的符文先用同倍率符文的平均價格當起點
    const similar = runes.held.map((r, s) => (r.mult === mult && now.price ? now.price[n + s] : 0)).filter(p => p > 0);
    const guess = similar.reduce((x, y) => x + y, 0) / (similar.length || 1);
    const types = [...new Set(actors.map(a => a.weaponName))];
    return types.map((type, i) => {
        const held = runes.held.map(r => ({ ...r }));
        const same = held.find(r => r.type === type && r.mult === mult);
        if (same) same.count++;
        else held.push({ type, mult, count: 1 });
        const next = solve({ ...runes, held }, now.price && (same ? now.price : Float64Array.from([...now.price, guess])), now.teams);
        onProgress((i + 1) / types.length);
        return { type, single: Math.max(0, next.single - now.single), multi: Math.max(0, next.multi - now.multi), exact: now.exact && next.exact };
    });
}

// 模擬抽卡用的快速配隊：只看基礎戰力最高的 SIM_ACTORS 人、不證明最佳，誤差遠小於抽卡的運氣
function quickTotals(actors, weapon, restrictWeapons, teamCount) {
    const strength = (a) => a.level * (RARITY_MULT[a.scarcity] || 1);
    const picked = actors.slice().sort((x, y) => strength(y) - strength(x)).slice(0, SIM_ACTORS);
    if (picked.length < 5) return { single: 0, multi: 0 };
    const model = { ...createModel(picked, weapon, restrictWeapons), keep: SIM_KEEP };
    const { byScore, best } = solveRoster(model, teamCount, undefined, null, 3);
    const single = byScore.length ? byScore[0].score : 0;
    return { single, multi: best ? best.total : single };
}

// 每個卡池各模擬 samples 次「抽 pulls 抽後整隊重算」，回傳平均提升與運氣好壞的範圍。
// 一次抽到很多角色時會互相搶位置，把各角色的提升相加會高估一倍以上，所以只能整隊重算。
// pools: [{ pickup, picks: [[名稱, 機率]] }]；每 pity 抽必出一張 pickup，中途自然抽到不會重置
// 每 batch 次就經由 onProgress 的第二個參數回報一次目前結果，頁面可以邊算邊顯示
// stages: { 名稱: { index, actors } }，index 為已持有角色的索引（未持有 -1），actors[i] 是多 i + 1 張後的狀態
function simulatePulls({ actors, pools, stages, pulls, pity, samples = 60, batch = 10, weapon = '保定', restrictWeapons = true, teamCount = 3 }, onProgress = () => {}) {
    const now = quickTotals(actors, weapon, restrictWeapons, teamCount);
    // 看板角色排最前面、其餘依名稱，再讓各卡池共用同一串亂數，比較時運氣成分會互相抵消
    const tables = pools.map(({ pickup, picks }) => {
        const sorted = picks.slice().sort((x, y) => (y[0] === pickup) - (x[0] === pickup) || (x[0] < y[0] ? -1 : 1));
        let sum = 0;
        return { pickup, names: sorted.map(x => x[0]), upto: sorted.map(x => (sum += x[1])) };
    });
    const results = pools.map(() => ({ single: [], multi: [], copies: 0 }));
    let seed = 20261228;
    const random = () => (seed = seed * 48271 % 2147483647) / 2147483647;
    for (let r = 0; r < samples; r++) {
        const rolls = Float64Array.from({ length: pulls }, random);
        tables.forEach(({ pickup, names, upto }, p) => {
            const copies = new Map();
            for (let i = 0; i < pulls; i++) {
                let name = pickup;
                if (!pickup || (i + 1) % pity) {
                    const x = upto.findIndex(u => rolls[i] < u);
                    if (x < 0) continue;
                    name = names[x];
                }
                copies.set(name, (copies.get(name) || 0) + 1);
            }
            const roster = actors.slice();
            copies.forEach((count, name) => {
                const stage = stages[name];
                if (!stage || !stage.actors.length) return;
                const actor = stage.actors[Math.min(count, stage.actors.length) - 1];
                if (stage.index >= 0) roster[stage.index] = actor;
                else roster.push(actor);
            });
            const { single, multi } = quickTotals(roster, weapon, restrictWeapons, teamCount);
            results[p].single.push(Math.max(0, single - now.single));
            results[p].multi.push(Math.max(0, multi - now.multi));
            results[p].copies += copies.get(pickup) || 0;
        });
        const ran = r + 1;
        onProgress(ran / samples, ran % batch === 0 && ran < samples ? report(ran) : undefined);
    }
    return report(samples);

    function summarize(list) {
        const sorted = list.slice().sort((x, y) => x - y);
        const mean = list.reduce((x, y) => x + y, 0) / list.length;
        const variance = list.reduce((sum, x) => sum + (x - mean) ** 2, 0) / list.length;
        const at = (q) => sorted[Math.min(list.length - 1, Math.floor(q * list.length))];
        return { mean, error: Math.sqrt(variance / list.length), low: at(0.1), high: at(0.9) };
    }
    function report(ran) {
        return results.map(({ single, multi, copies }) => ({ single: summarize(single), multi: summarize(multi), copies: copies / ran }));
    }
}

if (typeof module !== 'undefined') module.exports = { optimize, advise, optimizeRunes, adviseRunes, simulatePulls, quickTotals };
