#!/usr/bin/env node
"use strict";
/* 求解核心纯逻辑回归：共享快照、增量/全量评分依据、禁用格与真武神镯×大力丸定制联动。
 * 运行：node tools/test-solver.js（项目根目录，无第三方依赖） */

const fs = require("fs");
const path = require("path");
const ROOT = path.join(__dirname, "..");
const SolverCore = require(path.join(ROOT, "script/solver-core.js"));
const { WORKER_SOURCE } = require(path.join(ROOT, "script/solver-engine.js"));
const BLOCKS = new Function(`${fs.readFileSync(path.join(ROOT, "data/blocks.data.js"), "utf8")}; return BLOCKS;`)();

let pass = 0;
let fail = 0;
function ok(cond, msg) {
	if (cond) pass++;
	else {
		fail++;
		console.error(`FAIL: ${msg}`);
	}
}
function eq(a, b, msg) {
	ok(JSON.stringify(a) === JSON.stringify(b), `${msg}（期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}）`);
}
function near(a, b, msg, eps = 1e-9) {
	ok(Math.abs(a - b) <= eps, `${msg}（期望 ${b}±${eps}，实际 ${a}）`);
}

function item(type, name, opts = {}) {
	const group = opts.red ? BLOCKS[type].red : BLOCKS[type].normal;
	const d = group[name];
	if (!d) throw new Error(`测试法宝不存在：${type}/${name}`);
	const quality = opts.red ? 4 : opts.quality ?? 3;
	return {
		name,
		type,
		quality,
		bonus: d.bonus.slice(),
		attrs: (opts.red ? d.value : d.value[quality]).slice(),
		shape: d.shape.map((r) => r.slice()),
		max: opts.nums ?? 1,
	};
}
function snap(items, opts = {}) {
	return SolverCore.buildSnapshot({
		cols: opts.cols ?? 7,
		rows: opts.rows ?? 6,
		disabled: opts.disabled ?? [],
		items,
		weights: opts.weights ?? [1, 1, 1],
		fillFirst: opts.fillFirst ?? true,
		mode: opts.mode ?? "heuristic",
		timeLimitSec: opts.timeLimitSec ?? 30,
	});
}
const layout = (anchor, partner = null) => {
	const out = [{ item: 0, r: anchor[0], c: anchor[1] }];
	if (partner) out.push({ item: 1, r: partner[0], c: partner[1] });
	return out;
};

const rule = SolverCore.SYNERGY_RULE;
eq(rule.type, "体", "规则限定体系");
eq(rule.anchorName, "真武神镯", "规则锚点名称");
eq(rule.anchorQuality, 4, "规则锚点红色品质");
eq(rule.partnerName, "大力丸", "规则伙伴名称");
eq(rule.partnerArea, 1, "规则伙伴为单格");
eq(rule.bonusFactor, 100, "联动奖励倍数");
ok(WORKER_SOURCE.includes("function engPrepare") && WORKER_SOURCE.includes("synergyBonus") && WORKER_SOURCE.includes("engContrib"), "Worker 源码包含共享评分核心与联动逻辑");

/* ---- 快照：权重回退、常规属性上界与归一化 ---- */
{
	const onlyJin = [item("金", "玄金重剑")];
	const s0 = snap(onlyJin, { weights: [0, 0, 0] });
	eq(s0.weights, [1, 1, 1], "权重全 0 回退到 1:1:1");
	const s = SolverCore.engScoreLayout(s0, [{ item: 0, r: 0, c: 0 }]);
	const expected = s.details[0].finals.reduce((sum, v, j) => sum + v / s0.attrsMax[j], 0);
	near(s.score, expected, "单件三项归一化加权分");
	near(s.attrScore, s.score, "无联动时综合分等于常规属性分");
	eq(s.synergyScore, 0, "无联动时联动分为 0");
	eq(s.synergyHits, 0, "无联动时触发次数 0");
	// 同一形状放进禁用格重叠位置时，不产生合法摆放
	const disabled = [0, 1, 2, 3, 4, 5];
	const sd = snap(onlyJin, { weights: [1, 0, 0], disabled });
	const ctxd = SolverCore.engPrepare(sd);
	ok(ctxd.placements[0].length > 0 && ctxd.placements[0].every((pr) => pr.cells.every((ci) => !disabled.includes(ci))), "合法摆放不触碰禁用格");
}

/* ---- 定制联动：真武神镯 + 单格大力丸，上下左右接触才生效 ---- */
{
	const zhenwu = item("体", "真武神镯", { red: true });
	const dali = item("体", "大力丸", { quality: 3 });
	const pair = snap([zhenwu, dali], { weights: [1, 1, 1] });
	// 真武神镯五格/P 占 (0,0)(0,1)(1,0)(1,1)(2,0)；大力丸放 (2,1) 与最低行两格正交接触。
	const adjacent = SolverCore.engScoreLayout(pair, layout([0, 0], [2, 1]));
	eq(adjacent.synergyHits, 1, "一件真武神镯相邻大力丸触发一次");
	ok(adjacent.details[0].synergyHit && adjacent.details[0].synergyBonus > 0, "联动奖励记在真武神镯实例上");
	near(adjacent.ctx.synergyBonus, 100 * Math.max(1, adjacent.maxScore), "联动奖励 = 100 × 常规属性满分");
	near(adjacent.score, adjacent.attrScore + adjacent.synergyScore, "综合分 = 常规属性分 + 联动奖励");
	near(adjacent.synergyScore, adjacent.ctx.synergyBonus, "单次触发联动分");

	const far = SolverCore.engScoreLayout(pair, layout([0, 0], [3, 3]));
	eq(far.synergyHits, 0, "不相邻不触发联动");
	near(far.score, far.attrScore, "不触发时不加联动分");
	ok(adjacent.attrScore > far.attrScore, "相邻同时触发大力丸的邻接防御加成与神镯的相邻体修生命加成");

	// 放在 (3,1)：只与真武神镯的 (2,0) 成对角，仍不算相邻。
	const diagonal = SolverCore.engScoreLayout(pair, layout([0, 0], [3, 1]));
	eq(diagonal.synergyHits, 0, "对角接触不算相邻");

	// 同一件真武神镯同时接触两件大力丸，仍只计一次联动分。
	const pair2 = snap([zhenwu, dali, dali].map((x) => ({ ...x })), { weights: [1, 1, 1] });
	const twoPartners = SolverCore.engScoreLayout(pair2, [
		{ item: 0, r: 0, c: 0 },
		{ item: 1, r: 2, c: 1 },
		{ item: 2, r: 3, c: 0 },
	]);
	eq(twoPartners.synergyHits, 1, "同一件神镯贴多件大力丸只触发一次");
	near(twoPartners.synergyScore, twoPartners.ctx.synergyBonus, "多件大力丸不叠加同一神镯的联动分");

	// 两件神镯各自相邻一件大力丸：每件神镯各计一次。
	const pair4 = snap([zhenwu, dali, zhenwu, dali], { weights: [1, 0, 0] });
	const twoAnchors = SolverCore.engScoreLayout(pair4, [
		{ item: 0, r: 0, c: 0 },
		{ item: 1, r: 2, c: 1 },
		{ item: 2, r: 3, c: 0 },
		{ item: 3, r: 5, c: 1 },
	]);
	eq(twoAnchors.synergyHits, 2, "两件神镯各自相邻时各触发一次");
	near(twoAnchors.synergyScore, 2 * twoAnchors.ctx.synergyBonus, "多件神镯的联动分按件累加");

	// 权重与联动倍数关系：攻击权重 2 → 满分 2 → 单次奖励 200。
	const weighted = snap([zhenwu, dali], { weights: [2, 0, 0] });
	const wres = SolverCore.engScoreLayout(weighted, layout([0, 0], [2, 1]));
	near(wres.ctx.maxScore, 2, "单属性权重满分");
	near(wres.ctx.synergyBonus, 200, "联动奖励随满分尺度缩放");

	// 填满优先：联动分不并入 fillW，而是作为更高层目标；同联动次数下再比较占格/属性。
	const ff = SolverCore.engPrepare(snap([zhenwu, dali], { fillFirst: true }));
	const af = SolverCore.engPrepare(snap([zhenwu, dali], { fillFirst: false }));
	eq(ff.synergyBonus, af.synergyBonus, "联动奖励不随 fillFirst 改变");
	ok(ff.fillW > af.fillW, "填满优先的占格权重高于属性优先");
	ok(ff.fillW < ff.synergyBonus, "超高分联动奖励高于单格填满权重");
	ok(ff.items[0].maxC >= ff.synergyBonus + ff.items[0].attrMax, "神镯上界包含潜在联动奖励");
	ok(ff.items[1].maxC < ff.synergyBonus, "大力丸本身不获得联动奖励上界");

	// 规则严格限定在体·红色真武神镯×体·单格大力丸：改类型/名称即不触发。
	const wrongType = { ...zhenwu, type: "金" };
	const wt = SolverCore.engScoreLayout(snap([wrongType, dali]), layout([0, 0], [2, 1]));
	eq(wt.synergyHits, 0, "非体系真武神镯不触发联动");
	const wrongName = { ...zhenwu, name: "佛门宝杵" };
	const wn = SolverCore.engScoreLayout(snap([wrongName, dali]), layout([0, 0], [2, 1]));
	eq(wn.synergyHits, 0, "同形状的佛门宝杵不触发联动");
	const wrongPartner = { ...dali, name: "灵兽肉" };
	const wp = SolverCore.engScoreLayout(snap([zhenwu, wrongPartner]), layout([0, 0], [2, 1]));
	eq(wp.synergyHits, 0, "非大力丸不触发联动");
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
