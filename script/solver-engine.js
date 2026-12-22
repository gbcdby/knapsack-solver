/* 求解引擎：Web Worker 内的贪心 + 模拟退火 + LNS 修复，以及可注入 Blob Worker 的函数源码装配。
 * 依赖 solver-core.js 暴露的 SolverCore；不直接引用 DOM。 */
(function (global) {
	"use strict";
	const core = global.SolverCore || (typeof require === "function" ? require("./solver-core.js") : null);
	if (!core) throw new Error("SolverCore 未加载：请在 solver-engine.js 之前加载 solver-core.js");

	function engWorkerMain() {
		"use strict";
		let ctx = null;
		let snap = null;
		let stopped = false;
		let rand = Math.random;
		let WID = 0;
		let pendingAdopt = null; // 主线程岛模型迁移广播的全局最优（chunk 边界消费）

		function rng32(seed) {
			return function () {
				seed |= 0;
				seed = (seed + 0x6d2b79f5) | 0;
				let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
				t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
				return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
			};
		}

		self.onmessage = (e) => {
			const m = e.data;
			if (m.type === "start") {
				snap = m.snap;
				ctx = engPrepare(snap);
				stopped = false;
				WID = m.wid;
				rand = rng32(m.seed >>> 0 || 1);
				annealRun();
			} else if (m.type === "stop") {
				stopped = true;
			} else if (m.type === "adopt") {
				pendingAdopt = m;
			}
		};

		// 启发式：贪心构造初始解 + 模拟退火
		function annealRun() {
			const items = ctx.items;
			const placements = ctx.placements;
			const units = [];
			items.forEach((p) => {
				for (let k = 0; k < p.max; k++) {
					units.push({ item: p.idx, cells: null, pr: null, contrib: 0 });
				}
			});
			const n = units.length;
			const occ = new Int16Array(ctx.cellCount).fill(-1);
			snap.disabled.forEach((ci) => {
				occ[ci] = -2;
			});
			let score = 0;
			let iter = 0;
			let bestScore = 0;
			let bestLayout = [];
			let lastBestSent = -1;
			let repairs = 0; // LNS 修复成功次数（混合模式）
			let lnsAttempts = 0; // LNS 实际执行的修复次数（缓存命中跳过不计）
			let lastRepair = 0;
			let lastImproveAt = 0; // 全局最优最近一次刷新的时刻，LNS 只在平台期触发
			let lnsK = 2; // 自适应摧毁规模：连续 3 次修复无改进 +1（封顶 10），有改进回落 2
			let lnsFailStreak = 0;
			let lastAdoptAt = 0; // 最近一次采纳全局最优的时刻（迁移节流，保护多样性）
			const repairFailCache = new Set(); // 无改进的摧毁组合缓存（键含 bestScore，best 一变自动失效）

			// 混合模式：LNS（周期性摧毁 + 小规模精确修复）
			// 每 LNS_PERIOD 毫秒从历史最优布局摧毁 k 件，保留件固定（参与相邻加成），
			// 被毁件在空格内做带剪枝的精确修复搜索；预算 LNS_REPAIR_MS / LNS_REPAIR_NODES，
			// anytime：超时保留已找到的更优解。修复解采纳为退火新起点。
			// 修复搜索内部：DFS 只分支多格件（min-cell 顺序强制，同种副本无排列重复），
			// 单格件在叶子贪心补位；LP 面积帽 + 连通空区两级上界剪枝；
			// 无改进的摧毁组合进失败缓存，避免同 best 下重复空跑。
			const LNS_PERIOD = 3000;
			const LNS_REPAIR_MS = 500;
			const LNS_REPAIR_NODES = 500000;
			// 每件法宝的复合贡献上界统一由 solver-core.js 的 engPrepare 计算：
			//   maxC = 常规属性上界 + 可能的定制联动加分 + 空占面积 × fillW。
			// 上界同时供贪心/LNS 排序、LP 剪枝使用；增量贡献与全量重评共用 engContrib。
			const fillW = ctx.fillW;
			const maxC = items.map((p) => p.maxC);
			// 填满优先：fillW = 常规属性理论上界 + 1，同联动次数下任一格占满优先于属性差；
			// 属性优先：fillW = EPS（下限 1e-6，高于 Worker 1e-9 判优阈值），只作次级目标。
			// 定制联动加分是比 fillW 更高层的目标：真武神镯与大力丸相邻获得的奖励优先于
			// 填满/常规属性；同时联动加分不进入 fillW，不会反过来把占用格的权重抬成无限大。
			const hasSynergyPair =
				items.some((p) => p.synergyAnchor) && items.some((p) => p.synergyPartner);
			// 修复搜索按贡献上界降序尝试法宝，anytime 表现更好
			const eOrder =
				snap.mode === "lns"
					? items.map((p) => p.idx).sort((a, b) => maxC[b] - maxC[a])
					: null;
			// 单格件延后分配：DFS 只分支多格件，单格件在叶子贪心补位
			const multiOrder =
				snap.mode === "lns" ? eOrder.filter((e) => items[e].area > 1) : null;
			const singleOrder =
				snap.mode === "lns" ? eOrder.filter((e) => items[e].area === 1) : null;
			// LP 上界用：按贡献密度 maxC/area 降序做分数背包
			const densOrder =
				snap.mode === "lns"
					? items
							.map((p) => p.idx)
							.sort((a, b) => maxC[b] / items[b].area - maxC[a] / items[a].area)
					: null;

			// 热路径复用结构：scrA 外层影响集合遍历 / scrB engContrib 内层（两者并行遍历不冲突）；
			// aff 为扁平的贡献重算结果缓冲（ids/vals 定长数组），res 为各移动类型的共享返回对象。
			// try* 返回的 res 是复用对象，下一次同类 try 即失效——调用方须立即 apply/undo
			// 或只读取标量（delta），不得留存对象引用。
			const scrA = engAdjScratch(n);
			const scrB = engAdjScratch(n);
			const maxAff =
				items.reduce((m, p) => Math.max(m, p.per), 0) + 2; // 相邻上限 + 自身 + 余量
			const mkAff = () => ({
				ids: new Int32Array(maxAff),
				vals: new Float64Array(maxAff),
				n: 0,
			});
			const placeRes = { delta: 0, cells: null, aff: mkAff() };
			const removeRes = { delta: 0, cells: null, pr: null, aff: mkAff() };
			const moveRes = {
				delta: 0,
				oldCells: null,
				newCells: null,
				prOld: null,
				aff: mkAff(),
			};

			// 尝试摆放：占用合法则临时放上并把增量信息写入共享的 placeRes，否则返回 null
			function tryPlace(u, ui, pr) {
				const cells = pr.cells;
				for (let i = 0; i < cells.length; i++) {
					if (occ[cells[i]] !== -1) return null;
				}
				engAdjInto(ctx, occ, cells, ui, scrA);
				const adjList = scrA.list;
				const adjN = adjList.length;
				let oldSum = u.contrib;
				for (let i = 0; i < adjN; i++) oldSum += units[adjList[i]].contrib;
				for (let i = 0; i < cells.length; i++) occ[cells[i]] = ui;
				u.cells = cells;
				u.pr = pr;
				let newSum = 0;
				const aff = placeRes.aff;
				aff.n = 0;
				for (let i = 0; i < adjN; i++) {
					const a = adjList[i];
					const cv = engContrib(ctx, occ, units, a, scrB);
					aff.ids[aff.n] = a;
					aff.vals[aff.n] = cv;
					aff.n++;
					newSum += cv;
				}
				const cu = engContrib(ctx, occ, units, ui, scrB);
				aff.ids[aff.n] = ui;
				aff.vals[aff.n] = cu;
				aff.n++;
				newSum += cu;
				placeRes.delta = newSum - oldSum + cells.length * fillW;
				placeRes.cells = cells;
				return placeRes;
			}
			function applyPlace(u, res) {
				for (let i = 0; i < res.aff.n; i++) {
					units[res.aff.ids[i]].contrib = res.aff.vals[i];
				}
				score += res.delta;
			}
			function undoPlace(u, res) {
				res.cells.forEach((ci) => {
					occ[ci] = -1;
				});
				u.cells = null;
				u.pr = null;
			}
			function tryRemove(u, ui) {
				engAdjInto(ctx, occ, u.cells, ui, scrA);
				const adjList = scrA.list;
				const adjN = adjList.length;
				let oldSum = u.contrib;
				for (let i = 0; i < adjN; i++) oldSum += units[adjList[i]].contrib;
				const cells = u.cells;
				const pr = u.pr;
				for (let i = 0; i < cells.length; i++) occ[cells[i]] = -1;
				u.cells = null;
				u.pr = null;
				let newSum = 0;
				const aff = removeRes.aff;
				aff.n = 0;
				for (let i = 0; i < adjN; i++) {
					const a = adjList[i];
					const cv = engContrib(ctx, occ, units, a, scrB);
					aff.ids[aff.n] = a;
					aff.vals[aff.n] = cv;
					aff.n++;
					newSum += cv;
				}
				// 被移除件自身贡献清零（不计入 newSum），防止残留旧值污染后续 tryPlace 的 oldSum
				aff.ids[aff.n] = ui;
				aff.vals[aff.n] = 0;
				aff.n++;
				removeRes.delta = newSum - oldSum - cells.length * fillW;
				removeRes.cells = cells;
				removeRes.pr = pr;
				return removeRes;
			}
			function applyRemove(res) {
				for (let i = 0; i < res.aff.n; i++) {
					units[res.aff.ids[i]].contrib = res.aff.vals[i];
				}
				score += res.delta;
			}
			function undoRemove(u, ui, res) {
				res.cells.forEach((ci) => {
					occ[ci] = ui;
				});
				u.cells = res.cells;
				u.pr = res.pr;
			}
			function tryMove(u, ui, pr) {
				const oldCells = u.cells;
				const prOld = u.pr;
				for (let i = 0; i < pr.cells.length; i++) {
					const ci = pr.cells[i];
					if (occ[ci] !== -1 && occ[ci] !== ui) return null;
				}
				engAdjBegin(scrA);
				engAdjCollect(ctx, occ, oldCells, ui, scrA);
				for (let i = 0; i < oldCells.length; i++) occ[oldCells[i]] = -1;
				engAdjCollect(ctx, occ, pr.cells, ui, scrA);
				const adjList = scrA.list;
				const adjN = adjList.length;
				let oldSum = u.contrib;
				for (let i = 0; i < adjN; i++) oldSum += units[adjList[i]].contrib;
				for (let i = 0; i < pr.cells.length; i++) occ[pr.cells[i]] = ui;
				u.cells = pr.cells;
				u.pr = pr;
				let newSum = 0;
				const aff = moveRes.aff;
				aff.n = 0;
				for (let i = 0; i < adjN; i++) {
					const a = adjList[i];
					const cv = engContrib(ctx, occ, units, a, scrB);
					aff.ids[aff.n] = a;
					aff.vals[aff.n] = cv;
					aff.n++;
					newSum += cv;
				}
				const cu = engContrib(ctx, occ, units, ui, scrB);
				aff.ids[aff.n] = ui;
				aff.vals[aff.n] = cu;
				aff.n++;
				newSum += cu;
				moveRes.delta = newSum - oldSum;
				moveRes.oldCells = oldCells;
				moveRes.newCells = pr.cells;
				moveRes.prOld = prOld;
				return moveRes;
			}
			function applyMove(res) {
				for (let i = 0; i < res.aff.n; i++) {
					units[res.aff.ids[i]].contrib = res.aff.vals[i];
				}
				score += res.delta;
			}
			function undoMove(u, ui, res) {
				res.newCells.forEach((ci) => {
					occ[ci] = -1;
				});
				res.oldCells.forEach((ci) => {
					occ[ci] = ui;
				});
				u.cells = res.oldCells;
				u.pr = res.prOld;
			}
			function snapshotLayout() {
				const out = [];
				units.forEach((u) => {
					if (u.cells) out.push({ item: u.item, r: u.pr.r, c: u.pr.c });
				});
				return out;
			}

			// LNS：把修复后的布局采纳为退火当前状态（逐件重新摆放，增量重算贡献）
			function adoptLayout(lay) {
				units.forEach((u) => {
					u.cells = null;
					u.pr = null;
					u.contrib = 0;
				});
				occ.fill(-1);
				snap.disabled.forEach((ci) => {
					occ[ci] = -2;
				});
				score = 0;
				const used = new Set();
				lay.forEach((pl) => {
					let ui = -1;
					for (let i = 0; i < units.length; i++) {
						if (!used.has(i) && units[i].item === pl.item) {
							ui = i;
							break;
						}
					}
					if (ui < 0) return;
					used.add(ui);
					const pr = placements[pl.item].find(
						(p) => p.r === pl.r && p.c === pl.c,
					);
					if (!pr) return;
					const res = tryPlace(units[ui], ui, pr);
					if (res) applyPlace(units[ui], res);
				});
			}

			// LNS 修复：从历史最优布局移除 removed（下标集合）后，
			// 保留件固定，被毁件在空格内做分支限界搜索。
			// 三个从精确求解器借鉴的强化：
			// 1) 单格件延后分配：DFS 只分支多格件，叶子处按真实贡献贪心补单格
			//    （放单格总是正收益，部分解必被其补全支配，因此只在叶子评估候选）；
			// 2) LP 上界：剩余件按密度 maxC/area 降序做分数背包，面积帽收紧；
			// 3) 连通空区剪枝：存活节点算最大连通空区，放不下的大件从上界剔除。
			// 返回严格更优解（improved: true）或同分替代解（improved: false），都没有则 null
			function lnsRepair(removed) {
				const baseScore = bestScore;
				const insts = [];
				const occ2 = new Int16Array(ctx.cellCount).fill(-1);
				snap.disabled.forEach((ci) => {
					occ2[ci] = -3;
				});
				const rem = items.map(() => 0); // 多格件剩余副本数
				const remS = items.map(() => 0); // 单格件剩余副本数
				const kept = [];
				bestLayout.forEach((pl, i) => {
					if (removed.has(i)) {
						if (items[pl.item].area === 1) remS[pl.item]++;
						else rem[pl.item]++;
						return;
					}
					const p = items[pl.item];
					const cells = p.offs.map(
						([dr, dc]) => (pl.r + dr) * ctx.cols + (pl.c + dc),
					);
					cells.forEach((ci) => {
						occ2[ci] = insts.length;
					});
					insts.push({ item: pl.item, cells, contrib: 0 });
					kept.push(pl);
				});
				let cur = 0;
				insts.forEach((ins, i) => {
					ins.contrib = engContrib(ctx, occ2, insts, i, scrB);
					cur += ins.contrib;
				});
				const freeList = [];
				for (let ci = 0; ci < ctx.cellCount; ci++) {
					if (occ2[ci] === -1) freeList.push(ci);
				}
				let freeCnt = freeList.length;
				// 填满优先：保留件的占格部分（面积 × BIG）先计入复合分当前值
				cur += (ctx.freeCells - freeCnt) * fillW;
				let remMultiTotal = rem.reduce((a, b) => a + b, 0);
				let remSTotal = remS.reduce((a, b) => a + b, 0);
				const added = []; // 已补放实例 { item, r, c }
				let best = baseScore;
				let bestAdds = null;
				let bestAny = -1; // 子问题最优（不高于全局最优时作为同分替代候选）
				let bestAnyAdds = null;
				let nodes = 0;
				let aborted = false;
				const tEnd = Date.now() + LNS_REPAIR_MS;

				function placeInst2(e, pr) {
					const id = insts.length;
					engAdjInto(ctx, occ2, pr.cells, id, scrA);
					const adjList = scrA.list;
					const adjN = adjList.length;
					let oldSum = 0;
					for (let i = 0; i < adjN; i++) oldSum += insts[adjList[i]].contrib;
					pr.cells.forEach((ci) => {
						occ2[ci] = id;
					});
					insts.push({ item: e, cells: pr.cells, contrib: 0 });
					if (items[e].area === 1) {
						remS[e]--;
						remSTotal--;
					} else {
						rem[e]--;
						remMultiTotal--;
					}
					freeCnt -= pr.cells.length;
					let newSum = 0;
					for (let i = 0; i < adjN; i++) {
						const a = adjList[i];
						const cv = engContrib(ctx, occ2, insts, a, scrB);
						insts[a].contrib = cv;
						newSum += cv;
					}
					const cid = engContrib(ctx, occ2, insts, id, scrB);
					insts[id].contrib = cid;
					newSum += cid;
					cur += newSum - oldSum + pr.cells.length * fillW;
					added.push({ item: e, r: pr.r, c: pr.c });
				}
				function undoInst2(e, pr) {
					const id = insts.length - 1;
					engAdjInto(ctx, occ2, pr.cells, id, scrA);
					const adjList = scrA.list;
					const adjN = adjList.length;
					let oldSum = insts[id].contrib;
					for (let i = 0; i < adjN; i++) oldSum += insts[adjList[i]].contrib;
					pr.cells.forEach((ci) => {
						occ2[ci] = -1;
					});
					insts.pop();
					if (items[e].area === 1) {
						remS[e]++;
						remSTotal++;
					} else {
						rem[e]++;
						remMultiTotal++;
					}
					freeCnt += pr.cells.length;
					let newSum = 0;
					for (let i = 0; i < adjN; i++) {
						const a = adjList[i];
						const cv = engContrib(ctx, occ2, insts, a, scrB);
						insts[a].contrib = cv;
						newSum += cv;
					}
					cur += newSum - oldSum - pr.cells.length * fillW;
					added.pop();
				}
				// LP 上界：当前分 + 剩余件按密度降序的分数背包（面积帽为剩余空格数）
				function lpBound() {
					let b = cur,
						f = freeCnt;
					for (let oi = 0; oi < densOrder.length && f > 0; oi++) {
						const e = densOrder[oi];
						const a = items[e].area;
						const r = a === 1 ? remS[e] : rem[e];
						if (r <= 0) continue;
						const take = Math.min(r, f / a);
						b += take * maxC[e];
						f -= take * a;
					}
					return b;
				}
				const vis = new Uint8Array(ctx.cellCount);
				// 收紧上界：最大连通空区放不下的多格件不可能再摆，从 LP 中剔除
				function tightBound() {
					vis.fill(0);
					let compMax = 0;
					for (let i = 0; i < freeList.length; i++) {
						const s = freeList[i];
						if (occ2[s] !== -1 || vis[s]) continue;
						let size = 0;
						const stack = [s];
						vis[s] = 1;
						while (stack.length) {
							const ci = stack.pop();
							size++;
							const r = (ci / ctx.cols) | 0,
								c = ci % ctx.cols;
							if (r > 0 && occ2[ci - ctx.cols] === -1 && !vis[ci - ctx.cols]) {
								vis[ci - ctx.cols] = 1;
								stack.push(ci - ctx.cols);
							}
							if (
								r + 1 < ctx.rows &&
								occ2[ci + ctx.cols] === -1 &&
								!vis[ci + ctx.cols]
							) {
								vis[ci + ctx.cols] = 1;
								stack.push(ci + ctx.cols);
							}
							if (c > 0 && occ2[ci - 1] === -1 && !vis[ci - 1]) {
								vis[ci - 1] = 1;
								stack.push(ci - 1);
							}
							if (c + 1 < ctx.cols && occ2[ci + 1] === -1 && !vis[ci + 1]) {
								vis[ci + 1] = 1;
								stack.push(ci + 1);
							}
						}
						if (size > compMax) compMax = size;
					}
					let b = cur,
						f = freeCnt;
					for (let oi = 0; oi < densOrder.length && f > 0; oi++) {
						const e = densOrder[oi];
						const a = items[e].area;
						const r = a === 1 ? remS[e] : rem[e];
						if (r <= 0 || a > compMax) continue;
						const take = Math.min(r, f / a);
						b += take * maxC[e];
						f -= take * a;
					}
					return b;
				}
				// 单格件贪心补位：每件逐格试放，取真实贡献增量最大的空格
				const compPrs = [];
				function completeSingles() {
					for (let oi = 0; oi < singleOrder.length; oi++) {
						const e = singleOrder[oi];
						while (remS[e] > 0) {
							let bestCi = -1,
								bestDelta = -Infinity;
							for (let fi = 0; fi < freeList.length; fi++) {
								const ci = freeList[fi];
								if (occ2[ci] !== -1) continue;
								const pr = {
									cells: [ci],
									r: (ci / ctx.cols) | 0,
									c: ci % ctx.cols,
								};
								const before = cur;
								placeInst2(e, pr);
								const d = cur - before;
								undoInst2(e, pr);
								if (d > bestDelta) {
									bestDelta = d;
									bestCi = ci;
								}
							}
							if (bestCi < 0) break;
							const pr = {
								cells: [bestCi],
								r: (bestCi / ctx.cols) | 0,
								c: bestCi % ctx.cols,
							};
							placeInst2(e, pr);
							compPrs.push({ e, pr });
						}
					}
				}
				function undoCompletion() {
					while (compPrs.length) {
						const x = compPrs.pop();
						undoInst2(x.e, x.pr);
					}
				}
				function recordCandidate() {
					if (cur > best + 1e-9) {
						best = cur;
						bestAdds = added.slice();
					}
					if (cur > bestAny + 1e-9) {
						bestAny = cur;
						bestAnyAdds = added.slice();
					}
				}
				let ptr = 0;
				function dfs() {
					nodes++;
					if (
						(nodes & 1023) === 0 &&
						(nodes > LNS_REPAIR_NODES || Date.now() > tEnd)
					) {
						aborted = true;
						return;
					}
					while (ptr < freeList.length && occ2[freeList[ptr]] !== -1) ptr++;
					if (ptr >= freeList.length || remMultiTotal === 0) {
						// 叶子：多格件已定（或无空格），补上单格件即为完整候选
						completeSingles();
						recordCandidate();
						undoCompletion();
						return;
					}
					if (lpBound() < best - 1e-9) return;
					if (tightBound() < best - 1e-9) return;
					const cell = freeList[ptr];
					for (let oi = 0; oi < multiOrder.length; oi++) {
						const e = multiOrder[oi];
						if (rem[e] <= 0) continue;
						const pis = ctx.byMin[e].get(cell);
						if (!pis) continue;
						for (let x = 0; x < pis.length; x++) {
							const pr = placements[e][pis[x]];
							let ok = true;
							for (let y = 0; y < pr.cells.length; y++) {
								if (occ2[pr.cells[y]] !== -1) {
									ok = false;
									break;
								}
							}
							if (!ok) continue;
							placeInst2(e, pr);
							const sp = ptr;
							dfs();
							ptr = sp;
							undoInst2(e, pr);
							if (aborted) return;
						}
					}
					// 跳过分支：该格不作为任何多格件的最小格（仍可供单格件使用或留空）
					const sp = ptr;
					ptr++;
					dfs();
					ptr = sp;
				}
				dfs();
				if (bestAdds) {
					return {
						improved: true,
						score: best,
						layout: kept.concat(bestAdds),
					};
				}
				if (bestAnyAdds && bestAny >= baseScore - 1e-9) {
					return {
						improved: false,
						score: bestAny,
						layout: kept.concat(bestAnyAdds),
					};
				}
				return null;
			}

			// LNS：平台期触发（全局最优 LNS_PERIOD 毫秒未刷新），每周期 1 次摧毁-修复。
			// 摧毁：规模 k 自适应（2~10，连续失败扩大）；目标选择三种各 1/3——
			// 全随机、最差移除（实际贡献/上界 maxC 比最低的若干件中抽，低性价比件优先重排）、
			// 连通区域（BFS 扩到 k 件）。
			// 有严格改进则更新最优并采纳为退火新起点；
			// 无改进时 30% 概率采纳同分替代布局（中性移动，换盆跳出平台期）。
			function lnsCycle() {
				const placed = bestLayout.length;
				if (placed < 2) return;
				const k = Math.max(
					2,
					Math.min(lnsK + (((rand() * 3) | 0) - 1), 10, placed),
				);
				const removed = new Set();
				const roll = rand();
				if (roll < 1 / 3) {
					while (removed.size < k) removed.add((rand() * placed) | 0);
				} else if (roll < 2 / 3) {
					// 最差移除：重建最优布局占用并逐件算实际贡献，
					// 从贡献/上界比最低的候选池（至少 4 件、至多一半）中随机抽 k 件
					const occTmp = new Int16Array(ctx.cellCount).fill(-1);
					const instsTmp = [];
					bestLayout.forEach((pl, i) => {
						const p = items[pl.item];
						const cells = p.offs.map(
							([dr, dc]) => (pl.r + dr) * ctx.cols + (pl.c + dc),
						);
						cells.forEach((ci) => {
							occTmp[ci] = i;
						});
						instsTmp.push({ item: pl.item, cells });
					});
					const ratio = instsTmp.map((ins, i) => ({
						i,
						r: engContrib(ctx, occTmp, instsTmp, i, scrB) / maxC[ins.item],
					}));
					ratio.sort((a, b) => a.r - b.r);
					const pool = Math.max(4, Math.min(placed, (placed / 2) | 0));
					while (removed.size < k) {
						removed.add(ratio[(rand() * pool) | 0].i);
					}
				} else {
					const occTmp = new Int16Array(ctx.cellCount).fill(-1);
					const cellsOf = [];
					bestLayout.forEach((pl, i) => {
						const p = items[pl.item];
						const cells = p.offs.map(
							([dr, dc]) => (pl.r + dr) * ctx.cols + (pl.c + dc),
						);
						cellsOf.push(cells);
						cells.forEach((ci) => {
							occTmp[ci] = i;
						});
					});
					const queue = [(rand() * placed) | 0];
					removed.add(queue[0]);
					while (queue.length && removed.size < k) {
						const c2 = queue.shift();
						engAdjIds(ctx, occTmp, cellsOf[c2], c2).forEach((j) => {
							if (!removed.has(j) && removed.size < k) {
								removed.add(j);
								queue.push(j);
							}
						});
					}
				}
				const cacheKey =
					bestScore.toFixed(6) +
					"|" +
					[...removed].sort((a, b) => a - b).join(",");
				if (repairFailCache.has(cacheKey)) return;
				lnsAttempts++;
				const res = lnsRepair(removed);
				if (res && res.improved) {
					lnsK = 2;
					lnsFailStreak = 0;
				} else {
					// 失败缓存：同一 best（同分即同布局）下同一摧毁组合无改进，
					// 短期内重跑结果相同，跳过；FIFO 封顶，旧失败最终会被重试
					if (repairFailCache.size >= 500)
						repairFailCache.delete(repairFailCache.keys().next().value);
					repairFailCache.add(cacheKey);
					lnsFailStreak++;
					if (lnsFailStreak >= 3) {
						lnsFailStreak = 0;
						lnsK = Math.min(10, lnsK + 1);
					}
				}
				if (!res) return;
				if (res.improved) {
					repairs++;
					bestScore = res.score;
					bestLayout = res.layout;
					lastImproveAt = Date.now();
					adoptLayout(res.layout);
					return;
				}
				if (rand() < 0.3) adoptLayout(res.layout);
			}

			// 贪心初始解：按加权价值密度（带随机扰动）降序，各取采样到的最优位置
			function greedyInit() {
				const order = units.map((u, i) => {
					const p = items[u.item];
					// 同时选中真武神镯与大力丸时，先给神镯最高的贪心优先级，确保它先落位；
					// 大力丸后放时其相邻增量会重算神镯贡献并拿到超高联动分，再选相邻位置。
					const lead = hasSynergyPair && p.synergyAnchor ? ctx.synergyBonus : 0;
					return {
						u,
						i,
						key: ((p.wbase + lead) / p.area) * (0.6 + 0.8 * rand()),
					};
				});
				order.sort((a, b) => b.key - a.key);
				order.forEach((o) => {
					const pl = placements[o.u.item];
					if (!pl.length) return;
					// tryPlace 返回共享复用对象，只可取标量：记录最优摆放与增量值，不留存 res 引用
					let bestPr = null;
					let bestDelta = 0;
					for (let k = 0; k < 50; k++) {
						const pr = pl[(rand() * pl.length) | 0];
						const res = tryPlace(o.u, o.i, pr);
						if (res) {
							if (!bestPr || res.delta > bestDelta) {
								bestPr = pr;
								bestDelta = res.delta;
							}
							undoPlace(o.u, res);
						}
					}
					if (bestPr && bestDelta > 0) {
						const r2 = tryPlace(o.u, o.i, bestPr);
						if (r2) applyPlace(o.u, r2);
					}
				});
				bestScore = score;
				bestLayout = snapshotLayout();
				lastImproveAt = Date.now();
			}

			// 局部移动采样：placements 按行主序生成，索引相近 ≈ 位置相近；
			// 三角分布偏移，跨度取列表长的 1/8（至少 4），兼顾微调与小幅逃离
			function sampleNear(pl, pi) {
				const span = Math.max(4, pl.length >> 3);
				const off = ((rand() + rand() - 1) * span) | 0;
				let idx = pi + off;
				if (idx < 0) idx = 0;
				else if (idx >= pl.length) idx = pl.length - 1;
				return pl[idx];
			}

			// 相邻对重摆：选已摆放件 A 的一个相邻件 B，移除两者后各自贪心重摆
			// （采样 PAIR_SAMPLES 个摆放取增量最大）。拒绝或摆放失败时整体回滚到原位置。
			// 满盘时单件 move 几乎无处可走，成对重排是突破平台期的主要邻域。
			const PAIR_SAMPLES = 25;
			function pairStep(u, ui, T) {
				engAdjInto(ctx, occ, u.cells, ui, scrA);
				const adjN = scrA.list.length;
				if (!adjN) return;
				const bi = scrA.list[(rand() * adjN) | 0];
				const v = units[bi];
				const prA = u.pr;
				const prB = v.pr;
				const scoreBefore = score;
				applyRemove(tryRemove(u, ui));
				applyRemove(tryRemove(v, bi));
				const greedyPlace = (uu, uii) => {
					const pll = placements[uu.item];
					let bestPr = null;
					let bestDelta = -Infinity;
					for (let k = 0; k < PAIR_SAMPLES; k++) {
						const pr = pll[(rand() * pll.length) | 0];
						const res = tryPlace(uu, uii, pr);
						if (res) {
							if (res.delta > bestDelta) {
								bestDelta = res.delta;
								bestPr = pr;
							}
							undoPlace(uu, res);
						}
					}
					if (!bestPr) return false;
					applyPlace(uu, tryPlace(uu, uii, bestPr));
					return true;
				};
				const ok = greedyPlace(u, ui) && greedyPlace(v, bi);
				if (ok) {
					const delta = score - scoreBefore;
					if (delta >= 0 || rand() < Math.exp(delta / T)) {
						if (score > bestScore + 1e-9) {
							bestScore = score;
							bestLayout = snapshotLayout();
							lastImproveAt = Date.now();
						}
						return;
					}
				}
				// 回滚：撤下新位置（若有）后放回原位；空格只会更多，原位必定可放。
				// score 直接复原，消除 remove/place 多次累加的浮点极差
				if (u.cells) applyRemove(tryRemove(u, ui));
				if (v.cells) applyRemove(tryRemove(v, bi));
				applyPlace(u, tryPlace(u, ui, prA));
				applyPlace(v, tryPlace(v, bi, prB));
				score = scoreBefore;
			}

			function step(T) {
				iter++;
				const ui = (rand() * n) | 0;
				const u = units[ui];
				const pl = placements[u.item];
				if (!pl.length) return;
				let res = null;
				let kind = 0;
				if (u.cells) {
					const roll = rand();
					if (roll < 0.45) {
						// 移动：半数全随机跳，半数在当前位置附近局部微调
						const pr =
							rand() < 0.5
								? pl[(rand() * pl.length) | 0]
								: sampleNear(pl, u.pr.pi);
						res = tryMove(u, ui, pr);
						kind = 1;
					} else if (roll < 0.75) {
						pairStep(u, ui, T);
						return;
					} else {
						res = tryRemove(u, ui);
						kind = 2;
					}
				} else {
					res = tryPlace(u, ui, pl[(rand() * pl.length) | 0]);
					kind = 3;
				}
				if (!res) return;
				if (res.delta >= 0 || rand() < Math.exp(res.delta / T)) {
					if (kind === 1) applyMove(res);
					else if (kind === 2) applyRemove(res);
					else applyPlace(u, res);
					if (score > bestScore + 1e-9) {
						bestScore = score;
						bestLayout = snapshotLayout();
						lastImproveAt = Date.now();
					}
				} else {
					if (kind === 1) undoMove(u, ui, res);
					else if (kind === 2) undoRemove(u, ui, res);
					else undoPlace(u, res);
				}
			}

			greedyInit();
			lastBestSent = bestScore;
			postMessage({
				type: "best",
				wid: WID,
				score: bestScore,
				layout: bestLayout,
			});
			const t0 = Date.now();
			// 初始温度随初始分尺度自适应（归一化后分数量级远小于 1，不再用绝对下限）
			const T0 = Math.max(1e-6, score * 0.03);
			// 退火周期与耗时上限联动：有限时长内安排 4 个周期（重热 3 次），周期间按 0.6 衰减重热；不限时按 30 秒一周期
			const CYCLE =
				snap.timeLimitSec > 0
					? Math.max(2000, (snap.timeLimitSec * 1000) / 4)
					: 30000;
			function chunk() {
				if (stopped) return;
				const el = Date.now() - t0;
				const cyc = Math.floor(el / CYCLE);
				const T = Math.max(
					T0 * 1e-4,
					T0 * Math.pow(0.02, (el % CYCLE) / CYCLE) * Math.pow(0.6, cyc),
				);
				const tStart = Date.now();
				for (let k = 0; k < 20000; k++) step(T);
				// 岛模型迁移：主线程广播的全局最优在 chunk 边界采纳为退火新起点。
				// 节流间隔 ≥ LNS_PERIOD 保护线程多样性；同分不采纳
				if (pendingAdopt) {
					const ad = pendingAdopt;
					pendingAdopt = null;
					if (
						ad.score > bestScore + 1e-9 &&
						Date.now() - lastAdoptAt >= LNS_PERIOD
					) {
						lastAdoptAt = Date.now();
						adoptLayout(ad.layout);
						bestScore = score;
						bestLayout = snapshotLayout();
						lastImproveAt = Date.now();
						repairFailCache.clear();
					}
				}
				// 混合模式：全局最优 LNS_PERIOD 毫秒未刷新（平台期）才做摧毁-修复
				if (
					snap.mode === "lns" &&
					Date.now() - lastRepair >= LNS_PERIOD &&
					Date.now() - lastImproveAt >= LNS_PERIOD
				) {
					lastRepair = Date.now();
					lnsCycle();
				}
				const dt = (Date.now() - tStart) / 1000;
				postMessage({
					type: "status",
					wid: WID,
					iter,
					tps: dt > 0 ? Math.round(20000 / dt) : 0,
					temp: T,
					repairs,
					attempts: lnsAttempts,
				});
				if (bestScore > lastBestSent + 1e-9) {
					lastBestSent = bestScore;
					postMessage({
						type: "best",
						wid: WID,
						score: bestScore,
						layout: bestLayout,
					});
				}
				setTimeout(chunk, 0);
			}
			chunk();
		}
	}


	const WORKER_SOURCE = [
		core.engShapeOffsets.toString(),
		core.engPrepare.toString(),
		core.engAdjIds.toString(),
		core.engAdjScratch.toString(),
		core.engAdjBegin.toString(),
		core.engAdjCollect.toString(),
		core.engAdjInto.toString(),
		core.engContrib.toString(),
		`(${engWorkerMain.toString()})();`,
	].join("\n");

	const api = { engWorkerMain, WORKER_SOURCE };
	global.SolverEngine = api;
	if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
