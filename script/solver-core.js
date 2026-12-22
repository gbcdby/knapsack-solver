/**
 * 求解核心（纯函数，无 DOM）：评分、快照归一化、形状预计算与上界。
 *
 * 页面主线程、Web Worker 与 Node 基准共用这一份实现，不再各自复制评分/快照代码。
 * 浏览器以经典脚本加载后使用 globalThis.SolverCore；Node 可直接 require。
 *
 * 评分规则：
 *   相邻 = 两件法宝任意格子上下左右接触（对角不算，同件内部不算）。
 *   最终属性 = 基础值 × (1 + 自身加成% × 相邻同五行件数 + 收到的相邻加成%之和)。
 *   Min-Max 标准化 = 最终属性 ÷ 该属性理论上界 attrsMax（求和上界与
 *     单格密度上界 × max(42, 可用格数) 取较紧者，向上取整）。
 *   常规属性分 = Σ 属性 (标准化总值 × 用户权重)。
 *   特殊联动分（仅一条规则）：体·红色真武神镯只要与至少一件相邻的单格体·大力丸
 *     接触，每件真武神镯实例获得一次「100 × max(1, 常规属性满分)」的额外加分；
 *     同一件真武神镯贴多件大力丸仍只计一次，大力丸本身不加分。
 *   综合分 = 常规属性分 + 特殊联动分。
 *   填满优先的复合目标 = 综合分 + 已占格数 × fillW；特殊联动分不并入 fillW，
 *     因此超高分联动优先于「填满」与常规属性，只有同联动次数下才比较占格与属性。
 */
(function (global) {
	"use strict";

	/**
	 * 唯一一条定制联动规则。界面展示与文档都引用这里，避免出现第二套“魔法条件”。
	 * 匹配条件严格限定：体系、真武神镯、红色（品质 4）；伙伴为体系、大力丸、单格。
	 */
	const SYNERGY_RULE = Object.freeze({
		id: "ti-zhenwu-daliwan",
		label: "真武神镯 × 大力丸",
		type: "体",
		anchorName: "真武神镯",
		anchorQuality: 4,
		partnerName: "大力丸",
		partnerArea: 1,
		bonusFactor: 100,
	});

	/** 形状周边空格数：等于不与自身四邻接触的边数，用作可相邻法宝件数的上界。 */
	function countAdjacentCells(grid) {
		const rows = grid.length;
		const cols = rows > 0 ? grid[0].length : 0;
		const blocks = new Set();
		for (let r = 0; r < rows; r++) {
			for (let c = 0; c < cols; c++) {
				if (grid[r][c] === 1) blocks.add(`${r},${c}`);
			}
		}
		const directions = [
			[-1, 0],
			[1, 0],
			[0, -1],
			[0, 1],
		];
		const adjacent = new Set();
		for (let r = 0; r < rows; r++) {
			for (let c = 0; c < cols; c++) {
				if (grid[r][c] !== 1) continue;
				for (const [dr, dc] of directions) {
					const key = `${r + dr},${c + dc}`;
					if (!blocks.has(key)) adjacent.add(key);
				}
			}
		}
		return adjacent.size;
	}

	/**
	 * 构建 Worker / 基准共用的纯数据快照。
	 * 入参 items 已经解析好当前品质属性：[name, type, quality, bonus, attrs, shape, max]。
	 * 权重全 0 按 1:1:1 处理；返回值可直接结构化克隆发给 Worker。
	 */
	function buildSnapshot(input) {
		const { cols, rows, disabled = [], items: inputItems } = input;
		const fillFirst = input.fillFirst !== false;
		let weights = (input.weights || [0, 0, 0]).map((w) => Number(w) || 0);
		if (weights.every((w) => w === 0)) weights = [1, 1, 1];
		const bonusMax = [0, 0, 0];
		const items = inputItems.map((it) => {
			const attrs = [it.attrs[0] || 0, it.attrs[1] || 0, it.attrs[2] || 0, it.attrs[3] || 0];
			if (it.bonus[1] === 2) {
				bonusMax[it.bonus[0]] = Math.max(bonusMax[it.bonus[0]], attrs[3]);
			}
			return {
				name: it.name,
				type: it.type,
				quality: it.quality,
				bonus: it.bonus,
				attrs,
				shape: it.shape,
				max: it.max,
			};
		});
		// 各属性理论极值：单件乐观上界 = base × (1 + (自身加成 + 邻接加成上限) × 周边空格数 / 100)。
		const sumMax = [0, 0, 0];
		const densMax = [0, 0, 0];
		items.forEach((it) => {
			const selfPct = [0, 0, 0];
			if (it.bonus[1] === 1) selfPct[it.bonus[0]] = it.attrs[3];
			const gridCount = countAdjacentCells(it.shape);
			let area = 0;
			for (const row of it.shape) for (const v of row) if (v) area++;
			for (let j = 0; j < 3; j++) {
				const val = it.attrs[j] * (1 + (gridCount * (selfPct[j] + bonusMax[j])) / 100);
				sumMax[j] += val * it.max;
				densMax[j] = Math.max(densMax[j], val / area);
			}
		});
		// 固定 7×6 参考棋盘：归一化基准稳定，得分可跨棋盘配置比较；更大棋盘按可用格兜底。
		const REF_CELLS = 7 * 6;
		const refCells = Math.max(REF_CELLS, cols * rows - disabled.length);
		const attrsMax = [0, 1, 2].map((j) =>
			Math.ceil(Math.min(sumMax[j], densMax[j] * refCells)),
		);
		return {
			cols,
			rows,
			disabled: disabled.slice(),
			items,
			weights,
			attrsMax,
			mode: input.mode || "heuristic",
			fillFirst,
			timeLimitSec: input.timeLimitSec ?? 30,
			synergyBonusFactor:
				input.synergyBonusFactor == null ? SYNERGY_RULE.bonusFactor : input.synergyBonusFactor,
		};
	}

	/** 形状 -> 占用格偏移列表与包围盒。 */
	function engShapeOffsets(shape) {
		const offs = [];
		let w = 0;
		for (let r = 0; r < shape.length; r++) {
			for (let c = 0; c < shape[r].length; c++) {
				if (shape[r][c]) {
					offs.push([r, c]);
					w = Math.max(w, c + 1);
				}
			}
		}
		return { offs, h: shape.length, w, area: offs.length };
	}

	/**
	 * 快照 -> 预计算上下文：法宝偏移、自身/邻接收益、各属性上界与 fillW、合法摆放表。
	 * 该函数会被 toString() 注入 Worker，只能依赖参数、彼此与 JS 内置对象。
	 */
	function engPrepare(snap) {
		const cols = snap.cols;
		const rows = snap.rows;
		const weights = snap.weights;
		const cellCount = rows * cols;
		const disabledSet = new Set(snap.disabled);
		const invMax = snap.attrsMax.map((v) => (v > 0 ? 1 / v : 0));

		const items = snap.items.map((it, idx) => {
			const s = engShapeOffsets(it.shape);
			const cellSet = new Set(s.offs.map(([r, c]) => r * 1000 + c));
			let per = 0;
			for (const [r, c] of s.offs) {
				for (const [dr, dc] of [
					[1, 0],
					[-1, 0],
					[0, 1],
					[0, -1],
				]) {
					if (!cellSet.has((r + dr) * 1000 + (c + dc))) per++;
				}
			}
			const base = [it.attrs[0] || 0, it.attrs[1] || 0, it.attrs[2] || 0];
			const pct = it.attrs[3] || 0;
			const selfPct = [0, 0, 0];
			const adjPct = [0, 0, 0];
			if (it.bonus[1] === 1) selfPct[it.bonus[0]] = pct / 100;
			if (it.bonus[1] === 2) adjPct[it.bonus[0]] = pct / 100;
			// 定制联动规则：只在「体」体系内识别红色真武神镯与单格大力丸。
			const synergyAnchor =
				it.type === "体" &&
				it.name === "真武神镯" &&
				it.quality === 4;
			const synergyPartner = it.type === "体" && it.name === "大力丸" && s.area === 1;
			return {
				idx,
				name: it.name,
				ftype: it.type,
				quality: it.quality,
				offs: s.offs,
				h: s.h,
				w: s.w,
				area: s.area,
				per,
				base,
				// 加权基础分（贪心排序用）：base × invMax 是归一化，× weights 是加权，两层不合并。
				wbase:
					base[0] * invMax[0] * weights[0] +
					base[1] * invMax[1] * weights[1] +
					base[2] * invMax[2] * weights[2],
				selfPct,
				adjPct,
				max: it.max,
				synergyAnchor,
				synergyPartner,
			};
		});

		// 各五行的相邻加成比例总和：单件收益上界用（每件相邻最多贡献一次 max 或总和，均不超过该上界）。
		const typeAdjSum = {};
		items.forEach((p) => {
			const s = typeAdjSum[p.ftype] || (typeAdjSum[p.ftype] = [0, 0, 0]);
			s[0] += p.adjPct[0];
			s[1] += p.adjPct[1];
			s[2] += p.adjPct[2];
		});

		// 每件法宝的常规属性收益上界与联动加分。两者均计入 maxC，供贪心、LNS 分数背包上界共用。
		items.forEach((p) => {
			const tas = typeAdjSum[p.ftype];
			let attrMax = 0;
			for (let j = 0; j < 3; j++) {
				const raw = p.base[j] * (1 + (p.selfPct[j] + tas[j]) * p.per);
				attrMax += raw * invMax[j] * weights[j];
			}
			p.attrMax = attrMax;
		});
		const maxScore = weights.reduce((s, w, j) => s + (invMax[j] > 0 ? w : 0), 0);
		const bonusFactor = snap.synergyBonusFactor == null ? 0 : snap.synergyBonusFactor;
		const synergyBonus = bonusFactor * Math.max(1, maxScore);
		// 常规属性上界只包含 attrMax（满分 = maxScore）；fillW 不吸收联动加分，
		// 因而「超高分联动」在填满优先模式下也优先于占格与常规属性。
		const attrScoreCap =
			Math.ceil(
				items.reduce((s, p) => s + p.attrMax * p.max, 0),
			) + 1;
		const fillW = snap.fillFirst
			? attrScoreCap
			: Math.max(attrScoreCap * 1e-9, 1e-6);
		items.forEach((p) => {
			p.maxC = p.attrMax + (p.synergyAnchor ? synergyBonus : 0) + p.area * fillW;
		});

		// 全部合法摆放（不考虑占用），byMin 按摆放的最小格编号索引。
		const placements = [];
		const byMin = [];
		items.forEach((p) => {
			const list = [];
			const bm = new Map();
			for (let r = 0; r <= rows - p.h; r++) {
				for (let c = 0; c <= cols - p.w; c++) {
					const cells = p.offs.map(([dr, dc]) => (r + dr) * cols + (c + dc));
					if (cells.some((ci) => disabledSet.has(ci))) continue;
					const minCell = Math.min.apply(null, cells);
					if (!bm.has(minCell)) bm.set(minCell, []);
					bm.get(minCell).push(list.length);
					list.push({ r, c, cells, minCell, pi: list.length });
				}
			}
			placements.push(list);
			byMin.push(bm);
		});

		return {
			cols,
			rows,
			cellCount,
			freeCells: cellCount - snap.disabled.length,
			items,
			placements,
			byMin,
			weights,
			invMax,
			typeAdjSum,
			maxScore,
			synergyBonus,
			attrScoreCap,
			fillW,
			minArea: items.length ? Math.min.apply(null, items.map((p) => p.area)) : 0,
		};
	}

	/** 与实例 self 相邻（格子上下左右接触）的其他实例编号集合（主线程/非热路径用）。 */
	function engAdjIds(ctx, occ, cells, self) {
		const adj = new Set();
		const tryAdd = (ni) => {
			const v = occ[ni];
			if (v >= 0 && v !== self) adj.add(v);
		};
		for (const ci of cells) {
			const r = Math.floor(ci / ctx.cols);
			const c = ci % ctx.cols;
			if (r > 0) tryAdd(ci - ctx.cols);
			if (r < ctx.rows - 1) tryAdd(ci + ctx.cols);
			if (c > 0) tryAdd(ci - 1);
			if (c < ctx.cols - 1) tryAdd(ci + 1);
		}
		return adj;
	}

	// 相邻实例收集（热路径零分配版）：scratch 复用戳数组去重，结果写入 scratch.list。
	// 单次收集用 engAdjInto；同一轮并集（如 move 的旧/新位置）用 engAdjBegin 开一轮后
	// 多次 engAdjCollect。嵌套规则：外层遍历某个 scratch 的 list 时，内层 engContrib
	// 必须用另一个 scratch（调用处约定外层 A、内层 B）。
	function engAdjScratch(n) {
		return { stamp: new Int32Array(n), mark: 0, list: [] };
	}
	function engAdjBegin(scr) {
		scr.mark++;
		if (scr.mark >= 0x7fffffff) {
			scr.stamp.fill(0);
			scr.mark = 1;
		}
		scr.list.length = 0;
	}
	function engAdjCollect(ctx, occ, cells, self, scr) {
		const st = scr.stamp;
		const m = scr.mark;
		const list = scr.list;
		const cols = ctx.cols;
		const rows = ctx.rows;
		for (let x = 0; x < cells.length; x++) {
			const ci = cells[x];
			const r = (ci / cols) | 0;
			const c = ci % cols;
			if (r > 0) {
				const v = occ[ci - cols];
				if (v >= 0 && v !== self && st[v] !== m) {
					st[v] = m;
					list.push(v);
				}
			}
			if (r < rows - 1) {
				const v = occ[ci + cols];
				if (v >= 0 && v !== self && st[v] !== m) {
					st[v] = m;
					list.push(v);
				}
			}
			if (c > 0) {
				const v = occ[ci - 1];
				if (v >= 0 && v !== self && st[v] !== m) {
					st[v] = m;
					list.push(v);
				}
			}
			if (c < cols - 1) {
				const v = occ[ci + 1];
				if (v >= 0 && v !== self && st[v] !== m) {
					st[v] = m;
					list.push(v);
				}
			}
		}
	}
	function engAdjInto(ctx, occ, cells, self, scr) {
		engAdjBegin(scr);
		engAdjCollect(ctx, occ, cells, self, scr);
	}

	/**
	 * 实例 i 的贡献 = 常规属性收益 + 命中的定制联动奖励。
	 * 联动奖励记在真武神镯实例的贡献上；相邻收集仍用调用方传入的 scratch，零分配。
	 */
	function engContrib(ctx, occ, insts, i, scr) {
		const p = ctx.items[insts[i].item];
		engAdjInto(ctx, occ, insts[i].cells, i, scr);
		const list = scr.list;
		let same = 0;
		let recv0 = 0;
		let recv1 = 0;
		let recv2 = 0;
		let synergyHit = false;
		for (let x = 0; x < list.length; x++) {
			const q = ctx.items[insts[list[x]].item];
			if (p.synergyAnchor && q.synergyPartner) synergyHit = true;
			if (q.ftype !== p.ftype) continue;
			same++;
			recv0 += q.adjPct[0];
			recv1 += q.adjPct[1];
			recv2 += q.adjPct[2];
		}
		const r0 = p.base[0] * (1 + p.selfPct[0] * same + recv0);
		const r1 = p.base[1] * (1 + p.selfPct[1] * same + recv1);
		const r2 = p.base[2] * (1 + p.selfPct[2] * same + recv2);
		let score =
			r0 * ctx.invMax[0] * ctx.weights[0] +
			r1 * ctx.invMax[1] * ctx.weights[1] +
			r2 * ctx.invMax[2] * ctx.weights[2];
		if (synergyHit) score += ctx.synergyBonus;
		return score;
	}

	/**
	 * 主线程 / 基准的全量重评（含结算明细）。
	 * layout: [{ item, r, c }]，r/c 为包围盒左上角。
	 */
	function engScoreLayout(snap, layout) {
		const ctx = engPrepare(snap);
		const occ = new Int16Array(ctx.cellCount).fill(-1);
		snap.disabled.forEach((ci) => {
			occ[ci] = -2;
		});
		const insts = layout.map((pl, i) => {
			const p = ctx.items[pl.item];
			const cells = p.offs.map(([dr, dc]) => (pl.r + dr) * ctx.cols + (pl.c + dc));
			cells.forEach((ci) => {
				occ[ci] = i;
			});
			return { item: pl.item, cells, r: pl.r, c: pl.c };
		});

		const details = insts.map((inst, i) => {
			const p = ctx.items[inst.item];
			const adj = engAdjIds(ctx, occ, inst.cells, i);
			let same = 0;
			let synergyHit = false;
			const recv = [0, 0, 0];
			const recvDetail = [[], [], []];
			adj.forEach((j) => {
				const q = ctx.items[insts[j].item];
				if (p.synergyAnchor && q.synergyPartner) synergyHit = true;
				if (q.ftype !== p.ftype) return;
				same++;
				for (let a = 0; a < 3; a++) {
					if (q.adjPct[a] > 0) {
						recv[a] += q.adjPct[a];
						recvDetail[a].push({ name: q.name, pct: q.adjPct[a] * 100 });
					}
				}
			});
			const finals = [0, 1, 2].map(
				(j) => p.base[j] * (1 + p.selfPct[j] * same + recv[j]),
			);
			return {
				inst,
				p,
				same,
				recv,
				recvDetail,
				finals,
				synergyHit,
				synergyBonus: synergyHit ? ctx.synergyBonus : 0,
			};
		});

		const totals = [0, 0, 0];
		let synergyScore = 0;
		let synergyHits = 0;
		details.forEach((d) => {
			totals[0] += d.finals[0];
			totals[1] += d.finals[1];
			totals[2] += d.finals[2];
			if (d.synergyHit) {
				synergyHits++;
				synergyScore += d.synergyBonus;
			}
		});
		const invMax = snap.attrsMax.map((v) => (v > 0 ? 1 / v : 0));
		const norms = [
			totals[0] * invMax[0],
			totals[1] * invMax[1],
			totals[2] * invMax[2],
		];
		const attrScore =
			norms[0] * snap.weights[0] +
			norms[1] * snap.weights[1] +
			norms[2] * snap.weights[2];
		const maxScore = snap.weights.reduce(
			(s, w, j) => s + (invMax[j] > 0 ? w : 0),
			0,
		);
		return {
			score: attrScore + synergyScore,
			attrScore,
			synergyScore,
			synergyHits,
			maxScore,
			totals,
			details,
			insts,
			ctx,
		};
	}

	const api = {
		SYNERGY_RULE,
		countAdjacentCells,
		buildSnapshot,
		engShapeOffsets,
		engPrepare,
		engAdjIds,
		engAdjScratch,
		engAdjBegin,
		engAdjCollect,
		engAdjInto,
		engContrib,
		engScoreLayout,
	};
	global.SolverCore = api;
	if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
