// 國戰配隊計算（Web Worker）
// 枚舉所有五人隊伍算總戰力，再找出 k 隊角色不重複、總和最高的組合。
//
// 輸入 (postMessage):
// {
//   id,                 // 呼叫端自訂，原樣回傳
//   actors: [{ level, scarcity, category, nation, weaponName,
//              effect }],   // effect = parsed_passive_skills[該等級取 10 的倍數]
//   weapon,             // 符文名稱，預設「保定」
//   restrictWeapons,    // 每隊最多一名匕首/重擊/刀劍
//   teamCount,          // 想組幾隊（通常 3）
//   topN                // 單隊排行要回傳幾名
// }
// 回傳的隊伍以 actors 陣列索引表示成員。
// 戰力公式與 pages/calculator.html、cal_power/find_top_teams.py 相同：
//   等級 × 稀有度倍率 × 符文倍率 × (1 + ((1 + (攻擊%+血量%)/100) × (1 + 防禦%/100) − 1) × 0.2) / 10 + 4

const KEEP = 20000;          // 第一輪保留的候選隊伍數
const BUFFER = 1 << 20;      // 暫存區大小，滿了就修剪
const SECOND_PASS_CAP = 3000000;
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
            const result = optimize(event.data, (value) => self.postMessage({ id, type: 'progress', value }));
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

function optimize({ actors: rawActors, weapon = '保定', restrictWeapons = true, teamCount = 3, topN = 5 }, onProgress = () => {}) {
    const actors = prepareActors(rawActors, weapon);
    const n = actors.length;
    if (n < 5) return { totalTeams: 0, top: [], groups: null };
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
    const selfAh = Float64Array.from(actors, a => a.selfAh);
    const selfDef = Float64Array.from(actors, a => a.selfDef);
    const restricted = Uint8Array.from(actors, a => (restrictWeapons && a.restricted ? 1 : 0));

    const team = new Int32Array(5);
    const memberPowers = (t) => t.map(j => {
        let ah = selfAh[j], def = selfDef[j];
        for (const i of t) { ah += pAh[i * n + j]; def += pDef[i * n + j]; }
        return base[j] * (1 + ((1 + ah / 100) * (1 + def / 100) - 1) * 0.2) + 4;
    });
    function score() {
        let total = 0;
        for (let x = 0; x < 5; x++) {
            const j = team[x];
            let ah = selfAh[j], def = selfDef[j];
            for (let y = 0; y < 5; y++) {
                const k = team[y] * n + j;
                ah += pAh[k];
                def += pDef[k];
            }
            total += base[j] * (1 + ((1 + ah / 100) * (1 + def / 100) - 1) * 0.2) + 4;
        }
        return total;
    }

    // 枚舉所有合法隊伍，回呼 visit(score, packedId)
    let totalTeams = 0;
    let passBase = 0, passWeight = 1;  // 第二輪時進度條只走最後一段
    function enumerate(visit) {
        totalTeams = 0;
        for (let a = 0; a < n - 4; a++) {
            const ra = restricted[a];
            team[0] = a;
            for (let b = a + 1; b < n - 3; b++) {
                const rb = ra + restricted[b];
                if (rb > 1) continue;
                team[1] = b;
                for (let c = b + 1; c < n - 2; c++) {
                    const rc = rb + restricted[c];
                    if (rc > 1) continue;
                    team[2] = c;
                    for (let d = c + 1; d < n - 1; d++) {
                        const rd = rc + restricted[d];
                        if (rd > 1) continue;
                        team[3] = d;
                        for (let e = d + 1; e < n; e++) {
                            if (rd + restricted[e] > 1) continue;
                            team[4] = e;
                            totalTeams++;
                            visit(score(), (((a * 128 + b) * 128 + c) * 128 + d) * 128 + e);
                        }
                    }
                }
            }
            onProgress(passBase + (1 - Math.pow((n - 5 - a) / (n - 4), 5)) * passWeight);
        }
    }
    const unpack = (id) => {
        const t = [];
        for (let x = 0; x < 5; x++) { t.unshift(id % 128); id = Math.floor(id / 128); }
        return t;
    };

    // 收集分數 >= 門檻的隊伍；keep > 0 時會動態提高門檻只留前 keep 名
    function collect(threshold, keep) {
        let scores = new Float64Array(BUFFER);
        let ids = new Float64Array(BUFFER);
        let len = 0;
        let thr = threshold;
        let overflow = false;
        const prune = () => {  // 只留前 keep 名，並把門檻提高到第 keep 名的分數
            const order = Array.from({ length: len }, (_, i) => i).sort((x, y) => scores[y] - scores[x]);
            const s2 = new Float64Array(BUFFER), i2 = new Float64Array(BUFFER);
            for (let r = 0; r < keep; r++) { s2[r] = scores[order[r]]; i2[r] = ids[order[r]]; }
            scores = s2; ids = i2; len = keep;
            thr = Math.max(thr, scores[keep - 1]);
        };
        const grow = () => {
            const s2 = new Float64Array(scores.length * 2), i2 = new Float64Array(scores.length * 2);
            s2.set(scores); i2.set(ids); scores = s2; ids = i2;
        };
        enumerate((s, id) => {
            if (s < thr || overflow) return;
            if (len === scores.length) {
                if (keep > 0) {
                    prune();
                    if (s < thr) return;
                } else if (len >= SECOND_PASS_CAP) {
                    overflow = true;
                    return;
                } else {
                    grow();
                }
            }
            scores[len] = s; ids[len] = id; len++;
        });
        const order = Array.from({ length: len }, (_, i) => i).sort((x, y) => scores[y] - scores[x]);
        const limit = keep > 0 ? Math.min(keep, len) : len;
        const list = [];
        for (let r = 0; r < limit; r++) list.push({ score: scores[order[r]], members: unpack(ids[order[r]]) });
        return { list, overflow };
    }

    // 在已排序的候選裡找 k 隊不重複、總和最高（branch & bound，先用貪婪解當下界）
    function greedy(list, k) {
        const used = new Uint8Array(n);
        const picked = [];
        for (let r = 0; r < list.length && picked.length < k; r++) {
            if (list[r].members.some(m => used[m])) continue;
            list[r].members.forEach(m => { used[m] = 1; });
            picked.push(r);
        }
        return picked;
    }
    function bestK(list, k) {
        const seed = greedy(list, k);
        if (seed.length < k) return null;
        let best = seed.reduce((sum, r) => sum + list[r].score, 0);
        let bestPick = seed;
        const used = new Uint8Array(n);
        const stack = [];
        (function rec(start, total, left) {
            if (left === 0) {
                if (total > best) { best = total; bestPick = stack.slice(); }
                return;
            }
            for (let r = start; r < list.length; r++) {
                if (total + list[r].score * left <= best) return;
                const m = list[r].members;
                if (used[m[0]] || used[m[1]] || used[m[2]] || used[m[3]] || used[m[4]]) continue;
                for (const x of m) used[x] = 1;
                stack.push(r);
                rec(r + 1, total + list[r].score, left - 1);
                stack.pop();
                for (const x of m) used[x] = 0;
            }
        })(0, 0, k);
        return { total: best, picks: bestPick };
    }

    let { list } = collect(-Infinity, KEEP);
    const validTeams = totalTeams;
    if (!list.length) return { totalTeams: 0, top: [], groups: null };

    const describe = (r) => ({
        rank: r + 1,
        score: list[r].score,
        members: list[r].members,
        powers: memberPowers(list[r].members)
    });
    const top = list.slice(0, topN).map((_, r) => describe(r));

    // 能組幾隊就組幾隊
    let k = Math.min(teamCount, Math.floor(n / 5));
    let best = k >= 2 ? bestK(list, k) : null;
    if (!best && k >= 2 && validTeams > list.length) {
        // 候選清單湊不出 k 隊不重複，可能只是因為截斷：改收全部隊伍再試
        passBase = 0.5; passWeight = 0.5;
        const all = collect(-Infinity, 0);
        if (!all.overflow) list = all.list;
        best = bestK(list, k);
    }
    while (k >= 2 && !best) { k--; if (k >= 2) best = bestK(list, k); }
    if (!best || k < 2) return { totalTeams: validTeams, top, groups: null };

    // 最佳性檢查：最佳解裡每一隊都 >= 總和 − 另外 (k−1) 隊的上限 = total − (k−1)·第一名
    // 若候選清單末端分數已低於這個下限，代表所有可能的隊伍都在候選裡 → 全域最佳
    let exact = validTeams <= list.length;
    const needAbove = best.total - (k - 1) * list[0].score;
    if (!exact && list[list.length - 1].score < needAbove) exact = true;
    if (!exact) {
        // 第二輪：把所有 >= 下限的隊伍收進來再算一次
        passBase = 0.5; passWeight = 0.5;
        const second = collect(needAbove, 0);
        if (!second.overflow) {
            list = second.list;
            best = bestK(list, k) || best;
            exact = true;
        }
    }

    const greedyPick = greedy(list, k);
    return {
        totalTeams: validTeams,
        top,
        groups: {
            k,
            exact,
            best: { total: best.total, teams: best.picks.map(describe) },
            greedy: {
                total: greedyPick.reduce((sum, r) => sum + list[r].score, 0),
                teams: greedyPick.map(describe)
            }
        }
    };
}

if (typeof module !== 'undefined') module.exports = { optimize };
