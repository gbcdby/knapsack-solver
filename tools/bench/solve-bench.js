#!/usr/bin/env node
"use strict";
// 求解引擎无头 bench：直接用 worker_threads 运行 script/solver-engine.js 的 WORKER_SOURCE。
// 评分、快照构建、增量/全量对拍全部复用 script/solver-core.js，不再复制页面实现。
//
// 用法：
//   node tools/bench/solve-bench.js                                  # 全部用例，默认参数
//   node tools/bench/solve-bench.js --case 金系满编 --sec 5 --trials 1 --workers 2
//   node tools/bench/solve-bench.js --mode heuristic --fill-first
//   node tools/bench/solve-bench.js --mode lns --sec 30 --trials 5 --workers 4
//
// 输出：每个用例每次试验的最终复合分（常规属性 + 定制联动 + 占格×fillW）、
// 全量重评对拍结果、min/median/max 汇总与时间点分段分。

const fs = require("fs");
const path = require("path");
const { Worker } = require("worker_threads");

const ROOT = path.resolve(__dirname, "../..");
const SolverCore = require(path.join(ROOT, "script/solver-core.js"));
const { WORKER_SOURCE } = require(path.join(ROOT, "script/solver-engine.js"));

/** 测试用例：{ type, name, nums, quality?（默认 3=金）, red? } */
const CASES = [
	{
		name: "金系满编",
		cols: 7,
		rows: 6,
		weights: [1, 0, 0],
		fillFirst: false,
		spec: [
			{ type: "金", name: "金锋无影", nums: 1, red: true },
			{ type: "金", name: "龙渊七星", nums: 1, red: true },
			{ type: "金", name: "三尖两刃", nums: 1, red: true },
			{ type: "金", name: "金辉裂穹", nums: 1, red: true },
			{ type: "金", name: "朔气飞星", nums: 1, red: true },
			{ type: "金", name: "残虹断影", nums: 1, red: true },
			{ type: "金", name: "金翎荡云", nums: 1, red: true },
			{ type: "金", name: "亢金贯甲", nums: 1, red: true },
			{ type: "金", name: "玄金重剑", nums: 2 },
			{ type: "金", name: "玄金碎甲剑", nums: 2 },
			{ type: "金", name: "重金破阵矛", nums: 2 },
			{ type: "金", name: "曜金战身刀", nums: 2 },
			{ type: "金", name: "蕴金枪", nums: 2 },
			{ type: "金", name: "分金刀", nums: 2 },
		],
	},
	{
		name: "水火混编",
		cols: 7,
		rows: 6,
		weights: [1, 1, 1],
		fillFirst: false,
		spec: [
			{ type: "水", name: "玄冥坠星", nums: 1, red: true },
			{ type: "水", name: "弱水涓扇", nums: 1, red: true },
			{ type: "水", name: "玄水护心", nums: 1, red: true },
			{ type: "水", name: "凌波惊鸿", nums: 1, red: true },
			{ type: "水", name: "霜华千影剑", nums: 2 },
			{ type: "水", name: "冰魄凝神甲", nums: 2 },
			{ type: "水", name: "急冻流星锤", nums: 2 },
			{ type: "水", name: "净魂刃", nums: 2 },
			{ type: "火", name: "乾坤浑天", nums: 1, red: true },
			{ type: "火", name: "南明离炎", nums: 1, red: true },
			{ type: "火", name: "赤霄斩浪", nums: 1, red: true },
			{ type: "火", name: "炽影破锋刀", nums: 2 },
			{ type: "火", name: "拜火焚星笙", nums: 2 },
		],
	},
	{
		name: "雷系小盘",
		cols: 7,
		rows: 6,
		weights: [1, 0, 0],
		fillFirst: false,
		spec: [
			{ type: "雷", name: "五雷号令", nums: 1, red: true },
			{ type: "雷", name: "九霄镇魔", nums: 1, red: true },
			{ type: "雷", name: "鸣雷诛邪枪", nums: 2 },
			{ type: "雷", name: "玄阴霹雳鼓", nums: 2 },
			{ type: "雷", name: "雷元乌龙旗", nums: 2 },
			{ type: "雷", name: "雷灵珠", nums: 2 },
		],
	},
	{
		name: "真武联动",
		cols: 7,
		rows: 6,
		weights: [1, 1, 1],
		fillFirst: true,
		spec: [
			{ type: "体", name: "真武神镯", nums: 1, red: true },
			{ type: "体", name: "大力丸", nums: 2, quality: 3 },
			{ type: "体", name: "巨灵擎天", nums: 1, red: true },
			{ type: "体", name: "佛门宝杵", nums: 1, red: true },
		],
	},
];

function parseArgs() {
	const opt = {
		sec: 30,
		trials: 5,
		workers: 4,
		seed: 12345,
		case: null,
		mode: "lns",
		fillFirst: false,
	};
	const argv = process.argv.slice(2);
	for (let i = 0; i < argv.length; i++) {
		const k = argv[i];
		const v = argv[i + 1];
		if (k === "--fill-first") {
			opt.fillFirst = true;
			continue;
		}
		if (k === "--sec") opt.sec = Number(v);
		else if (k === "--trials") opt.trials = Number(v);
		else if (k === "--workers") opt.workers = Number(v);
		else if (k === "--seed") opt.seed = Number(v);
		else if (k === "--case") opt.case = v;
		else if (k === "--mode") opt.mode = v;
		else throw new Error(`未知参数：${k}`);
		if (k.startsWith("--")) i++;
	}
	return opt;
}

function loadBlocks() {
	const src = fs.readFileSync(path.join(ROOT, "data/blocks.data.js"), "utf8");
	return new Function(`${src}; return BLOCKS;`)();
}

/** 把用例 spec 解析为 SolverCore.buildSnapshot 需要的带 attrs 条目。 */
function buildSelected(BLOCKS, spec) {
	return spec.map((s) => {
		const detail = s.red ? BLOCKS[s.type].red[s.name] : BLOCKS[s.type].normal[s.name];
		if (!detail) throw new Error(`法宝不存在：${s.type}/${s.name}`);
		const quality = s.red ? 4 : s.quality != null ? s.quality : 3;
		return {
			name: s.name,
			type: s.type,
			quality,
			bonus: detail.bonus,
			attrs: s.red ? detail.value : detail.value[quality],
			shape: detail.shape,
			max: s.nums,
		};
	});
}

// Node worker_threads 没有浏览器的 self/postMessage，补一层兼容。
const NODE_SHIM = `const { parentPort } = require("worker_threads");
const self = {};
Object.defineProperty(self, "onmessage", {
	set(fn) { parentPort.on("message", (data) => fn({ data })); },
});
const postMessage = (msg) => parentPort.postMessage(msg);
`;

/** 单次试验：workers 个线程跑 sec 秒，主线程复刻页面的“取最优 + 迁移广播”角色。 */
function runTrial(workerCode, snap, opt, trialSeed) {
	return new Promise((resolve, reject) => {
		const workers = [];
		const wBest = new Array(opt.workers).fill(null);
		let global = null;
		const timeline = [];
		const t0 = Date.now();
		for (let w = 0; w < opt.workers; w++) {
			const worker = new Worker(NODE_SHIM + workerCode, { eval: true });
			worker.on("error", reject);
			worker.on("message", (m) => {
				if (m.type === "best") {
					wBest[m.wid] = m.score;
					if (!global || m.score > global.score + 1e-9) {
						global = { score: m.score, layout: m.layout, t: Date.now() - t0 };
						timeline.push(global);
					}
				}
			});
			worker.postMessage({
				type: "start",
				wid: w,
				seed: (trialSeed ^ ((w + 1) * 2654435761)) >>> 0,
				snap,
			});
			workers.push(worker);
		}
		const migrateTimer = setInterval(() => {
			if (!global) return;
			const margin = Math.max(1e-9, global.score * 0.001);
			workers.forEach((wk, w) => {
				if (wBest[w] != null && wBest[w] < global.score - margin) {
					wk.postMessage({ type: "adopt", score: global.score, layout: global.layout });
				}
			});
		}, 2000);
		setTimeout(() => {
			clearInterval(migrateTimer);
			workers.forEach((w) => w.postMessage({ type: "stop" }));
			setTimeout(() => {
				Promise.all(workers.map((w) => w.terminate())).then(() =>
					resolve({ best: global, timeline }),
				);
			}, 300);
		}, opt.sec * 1000);
	});
}

function median(arr) {
	const s = [...arr].sort((a, b) => a - b);
	const mid = s.length >> 1;
	return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function scoreAt(timeline, ms) {
	let v = 0;
	for (const p of timeline) {
		if (p.t <= ms) v = p.score;
		else break;
	}
	return v;
}

async function main() {
	const opt = parseArgs();
	const BLOCKS = loadBlocks();
	const cases = opt.case ? CASES.filter((c) => c.name === opt.case) : CASES;
	if (!cases.length) throw new Error(`用例不存在：${opt.case}`);
	const marks = [];
	for (let t = 5; t <= opt.sec; t += 5) marks.push(t * 1000);
	console.log(
		`引擎：script/solver-core.js + script/solver-engine.js｜模式 ${opt.mode}｜${opt.workers} 线程 × ${opt.sec}s × ${opt.trials} 次`,
	);
	for (const c of cases) {
		const selected = buildSelected(BLOCKS, c.spec);
		const snap = SolverCore.buildSnapshot({
			cols: c.cols,
			rows: c.rows,
			disabled: [],
			items: selected,
			weights: c.weights,
			mode: opt.mode,
			fillFirst: opt.fillFirst || c.fillFirst,
			timeLimitSec: opt.sec,
		});
		const totalUnits = selected.reduce((s, it) => s + it.max, 0);
		const totalArea = selected.reduce(
			(s, it) => s + SolverCore.engShapeOffsets(it.shape).area * it.max,
			0,
		);
		const rule = SolverCore.SYNERGY_RULE;
		const hasRulePair =
			selected.some((it) => it.type === rule.type && it.name === rule.anchorName && it.quality === rule.anchorQuality) &&
			selected.some((it) => it.type === rule.type && it.name === rule.partnerName && SolverCore.engShapeOffsets(it.shape).area === rule.partnerArea);
		console.log(
			`\n== ${c.name}：${c.cols}×${c.rows}，${totalUnits} 件 / 总面积 ${totalArea}，权重 ${snap.weights}，${snap.fillFirst ? "填满优先" : "属性优先"}${hasRulePair ? "，含真武神镯×大力丸联动" : ""} ==`,
		);
		const finals = [];
		const markScores = marks.map(() => []);
		for (let t = 0; t < opt.trials; t++) {
			const { best, timeline } = await runTrial(WORKER_SOURCE, snap, opt, (opt.seed + t * 7919) >>> 0);
			const finalScore = best ? best.score : 0;
			finals.push(finalScore);
			marks.forEach((ms, i) => markScores[i].push(scoreAt(timeline, ms)));
			let verify = "无布局";
			let detailTxt = "";
			if (best) {
				const full = SolverCore.engScoreLayout(snap, best.layout);
				const filled = full.insts.reduce((s, ins) => s + ins.cells.length, 0);
				const expected = full.score + filled * full.ctx.fillW;
				const diff = Math.abs(finalScore - expected);
				verify =
					diff <= 1e-4 * (1 + Math.abs(expected))
						? "对拍OK"
						: `对拍FAIL(Worker ${finalScore.toFixed(6)} vs 全量 ${expected.toFixed(6)})`;
				detailTxt = `，常规 ${full.attrScore.toFixed(4)} + 联动 ${full.synergyScore.toFixed(4)}，占格 ${filled}`;
			}
			console.log(
				`  试验 ${t + 1}：复合分 ${finalScore.toFixed(6)}${detailTxt}（${marks.map((ms, i) => `${ms / 1000}s=${markScores[i][t].toFixed(4)}`).join(" ")}）${verify}`,
			);
			if (verify.startsWith("对拍FAIL")) process.exitCode = 1;
		}
		console.log(
			`  汇总：min ${Math.min(...finals).toFixed(6)}｜median ${median(finals).toFixed(6)}｜max ${Math.max(...finals).toFixed(6)}`,
		);
		console.log(
			`  时间点 median：${marks.map((ms, i) => `${ms / 1000}s=${median(markScores[i]).toFixed(4)}`).join(" ") || "无（不足5秒）"}`,
		);
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
