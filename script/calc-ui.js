/* 主页面计算界面层：Worker 池管理、状态日志、结果重评与展示、计算控件。
 * 纯评分和搜索算法在 solver-core.js / solver-engine.js，本文件不复制它们。 */
/** 计算：状态 */
// 计算状态：运行期间锁定「应用到布局」、权重输入、模式 / 线程数 / 耗时上限以及
// 法宝列表 / 已选列表的全部编辑控件（仅可查看），
// 直到用户主动停止、达到耗时上限或计算完成才恢复
const calcState = { running: false };

// 计算目标权重：0 表示不关心该属性
const calcWeights = { atk: 0, def: 0, hp: 0 };

// 快速求解模式固定的耗时上限（秒），不可调整
const QUICK_SOLVE_SEC = 3;
// 混合最优模式下用户自设的耗时上限
let lnsTimeLimitSec = 30;

function setCalcRunning(running) {
	calcState.running = running;
	els.calcBtn.textContent = running ? "停止计算" : "开始计算";
	els.applyBoardBtn.disabled = running;
	els.modeSelect.disabled = running;
	els.fillFirst.disabled = running;
	els.workerCount.disabled = running;
	els.timeLimit.disabled = running;

	[els.weightAtk, els.weightDef, els.weightHp].forEach((ipt) => {
		ipt.disabled = running;
	});

	// 法宝列表与已选列表：禁用所有编辑控件，仅保留查看与滚动
	[els.leftPanel, els.selectedPanel].forEach((panel) => {
		panel.querySelectorAll("select, input, button").forEach((ctrl) => {
			ctrl.disabled = running;
		});
	});

	updateRecallBtn();
}

/** 计算：引擎管理 */
const engine = {
	workers: new Map(), // wid -> Worker（任意线程退出时实时删除，全部退出则终止计算）
	stats: {},
	wbest: {}, // 各线程最近上报的复合分（迁移落后判定用）
	best: null, // { score, wscore, layout, result }
	snap: null,
	mode: "heuristic",
	workerCount: 2,
	timeLimitSec: 30, // 耗时上限（秒），0 表示不限
	startTime: 0,
	statusTimer: null,
	limitTimer: null,
	migrateTimer: null,
	blobUrl: null,
};

const fmtNum = (v) => {
	const r = Math.round(v * 10) / 10;
	return Number.isInteger(r) ? String(r) : r.toFixed(1);
};

// 归一化展示：得分 ÷ 常规属性满分（= 各有效属性权重之和）。有特殊联动时综合分可超过 1。
const fmtScore = (score, maxScore) =>
	maxScore > 0 ? `${(score / maxScore).toFixed(4)}` : score.toFixed(4);

/** 统一日志分数格式：无联动时与原“总分”一致；有联动时明示常规属性与联动奖励两部分。 */
function fmtScoreBreakdown(r) {
	if (!(r.synergyScore > 0)) return `总分 ${fmtScore(r.score, r.maxScore)}`;
	return (
		`总分 ${fmtScore(r.score, r.maxScore)}` +
		`（常规属性 ${fmtScore(r.attrScore, r.maxScore)} + 联动奖励 ${fmtScore(r.synergyScore, r.maxScore)}，触发 ${r.synergyHits} 次）`
	);
}

function logLine(text, cls) {
	const line = document.createElement("div");
	line.className = `log-line ${cls || ""}`;
	line.textContent = text;
	els.logScroll.appendChild(line);
	els.logScroll.scrollTop = els.logScroll.scrollHeight;
}

function logStatus(text) {
	els.logStatus.textContent = text;
}

/**
 * 页面输入 -> 纯数据快照。归一化、上界、权重回落等算法全部在 SolverCore.buildSnapshot，
 * 这里只把已选条目解析成当前品质属性并补充日志。
 */
function buildSnapshot() {
	const weights = [calcWeights.atk, calcWeights.def, calcWeights.hp];
	if (weights.every((w) => w === 0)) logLine("三项权重全为 0，按等权 1:1:1 计算", "log-sys");
	const { cols, rows } = boardState;
	const disabled = [...boardState.disabled].map((key) => {
		const [r, c] = key.split(",").map(Number);
		return r * cols + c;
	});
	return SolverCore.buildSnapshot({
		cols,
		rows,
		disabled,
		weights,
		items: selectedBlocks.map((it) => ({
			name: it.name,
			type: it.type,
			quality: it.quality,
			bonus: it.bonus,
			attrs: getItemAttrs(it),
			shape: it.shape,
			max: it.nums,
		})),
		mode: els.modeSelect.value,
		fillFirst: els.fillFirst.checked,
		timeLimitSec: engine.timeLimitSec,
	});
}

/** 计算：布局结果与日志渲染 */
// 品质色直接引用 :root 中的 CSS 变量，保证 JS 与样式共用同一颜色来源
const QUALITY_COLOR = ["green", "blue", "purple", "gold", "red"].map(
	(name) => `var(--color-${name})`,
);

/** 实时布局棋盘：canvas 绘制 */
// 格子边长（CSS px），与原 DOM 格子的 2em 一致
const LAYOUT_CELL = 32;

// 悬浮提示命中测试用的棋盘占用表（-1 = 空格/禁用）
let layoutOwner = null;
let layoutDims = { cols: 0, rows: 0 };

// canvas 不认 var() 与 color-mix()，用探针元素把 CSS 颜色解析成 rgb()
const colorProbe = document.createElement("div");
colorProbe.style.cssText = "position:absolute;visibility:hidden";

// 棋子描边环用的离屏画布，每次绘制复用
const outlineOff = document.createElement("canvas");

function resolveColor(cssColor) {
	if (!colorProbe.parentNode) document.body.appendChild(colorProbe);
	colorProbe.style.color = cssColor;
	return getComputedStyle(colorProbe).color;
}

// 把布局画到 canvas：空格/禁用铺底 → 棋子连续填充 → 网格线（外框整圈收在
// 画布内，内部线段只画在两侧都无棋子的位置）→ 棋子描边环（离屏生成整圈
// 连续的 2px 描边，异件相邻处只有一条线）。
// 分层绘制后空格子四周永远只有统一的浅灰网格线
// result 为 null 时只画空棋盘；board 默认取当前已应用棋盘，回溯时传历史快照
function drawLayoutCanvas(result, board = boardState) {
	const { cols, rows, disabled } = board;
	const owner = new Array(cols * rows).fill(-1);
	if (result) {
		result.insts.forEach((inst, i) =>
			inst.cells.forEach((ci) => {
				owner[ci] = i;
			}),
		);
	}
	layoutOwner = owner;
	layoutDims = { cols, rows };

	let canvas = els.layoutGrid.querySelector("canvas");
	if (!canvas) {
		canvas = document.createElement("canvas");
		els.layoutGrid.replaceChildren(canvas);
	}
	// 按设备像素比放大画布再缩放回 CSS 尺寸，保证线条清晰
	const dpr = window.devicePixelRatio || 1;
	canvas.width = cols * LAYOUT_CELL * dpr;
	canvas.height = rows * LAYOUT_CELL * dpr;
	canvas.style.width = `${cols * LAYOUT_CELL}px`;
	canvas.style.height = `${rows * LAYOUT_CELL}px`;
	const ctx = canvas.getContext("2d");
	ctx.scale(dpr, dpr);

	const cssVar = (name) =>
		getComputedStyle(document.documentElement).getPropertyValue(name).trim();
	const colors = {
		grid: cssVar("--border-strong"),
		disabled: cssVar("--color-gray"),
		white: cssVar("--white"),
		numShadow: cssVar("--cell-num-shadow"),
		quality: QUALITY_COLOR.map((c) => resolveColor(c)),
		// 所有棋子统一的描边色，比网格线略深
		edge: cssVar("--piece-edge"),
	};
	const pieceAt = (r, c) =>
		r >= 0 && c >= 0 && r < rows && c < cols ? owner[r * cols + c] : -1;

	// 铺底：空格白、禁用格灰
	for (let r = 0; r < rows; r++) {
		for (let c = 0; c < cols; c++) {
			ctx.fillStyle = disabled.has(`${r},${c}`)
				? colors.disabled
				: colors.white;
			ctx.fillRect(c * LAYOUT_CELL, r * LAYOUT_CELL, LAYOUT_CELL, LAYOUT_CELL);
		}
	}

	// 棋子：同件格子连续填充，内部不画任何线
	if (result) {
		result.insts.forEach((inst, i) => {
			ctx.fillStyle = colors.quality[result.details[i].p.quality];
			inst.cells.forEach((ci) => {
				const r = Math.floor(ci / cols);
				const c = ci % cols;
				ctx.fillRect(c * LAYOUT_CELL, r * LAYOUT_CELL, LAYOUT_CELL, LAYOUT_CELL);
			});
		});
	}

	// 网格线：外框整圈收在画布内；内部线段只画在两侧都无棋子的位置
	ctx.strokeStyle = colors.grid;
	ctx.lineWidth = 1;
	ctx.beginPath();
	ctx.strokeRect(0.5, 0.5, cols * LAYOUT_CELL - 1, rows * LAYOUT_CELL - 1);
	for (let r = 1; r < rows; r++) {
		for (let c = 0; c < cols; c++) {
			if (pieceAt(r - 1, c) < 0 && pieceAt(r, c) < 0) {
				const y = r * LAYOUT_CELL + 0.5;
				ctx.moveTo(c * LAYOUT_CELL, y);
				ctx.lineTo((c + 1) * LAYOUT_CELL, y);
			}
		}
	}
	for (let c = 1; c < cols; c++) {
		for (let r = 0; r < rows; r++) {
			if (pieceAt(r, c - 1) < 0 && pieceAt(r, c) < 0) {
				const x = c * LAYOUT_CELL + 0.5;
				ctx.moveTo(x, r * LAYOUT_CELL);
				ctx.lineTo(x, (r + 1) * LAYOUT_CELL);
			}
		}
	}
	ctx.stroke();

	if (result) {
		// 棋子轮廓：离屏画布上把棋子格子向外扩 1px 填满，再挖掉内部
		// （与同件相邻的边不内收），得到整圈连续、均匀 2px 的描边环，
		// 不会在拐点处断开；异件相邻时两侧描边环坐标重合，后画的覆盖
		// 先画的，只剩一条线，不会叠加变粗
		outlineOff.width = canvas.width;
		outlineOff.height = canvas.height;
		const octx = outlineOff.getContext("2d");
		result.insts.forEach((inst, i) => {
			octx.save();
			octx.setTransform(dpr, 0, 0, dpr, 0, 0);
			octx.clearRect(0, 0, cols * LAYOUT_CELL, rows * LAYOUT_CELL);
			octx.fillStyle = "#000";
			inst.cells.forEach((ci) => {
				const r = Math.floor(ci / cols);
				const c = ci % cols;
				octx.fillRect(
					c * LAYOUT_CELL - 1,
					r * LAYOUT_CELL - 1,
					LAYOUT_CELL + 2,
					LAYOUT_CELL + 2,
				);
			});
			octx.globalCompositeOperation = "destination-out";
			inst.cells.forEach((ci) => {
				const r = Math.floor(ci / cols);
				const c = ci % cols;
				// 棋盘边缘的边向外扩的部分被画布裁掉，内收 2px 补偿，
				// 保持整圈描边视觉宽度一致
				const l = pieceAt(r, c - 1) === i ? 0 : c === 0 ? 2 : 1;
				const rt = pieceAt(r, c + 1) === i ? 0 : c === cols - 1 ? 2 : 1;
				const t = pieceAt(r - 1, c) === i ? 0 : r === 0 ? 2 : 1;
				const b = pieceAt(r + 1, c) === i ? 0 : r === rows - 1 ? 2 : 1;
				octx.fillRect(
					c * LAYOUT_CELL + l,
					r * LAYOUT_CELL + t,
					LAYOUT_CELL - l - rt,
					LAYOUT_CELL - t - b,
				);
			});
			octx.globalCompositeOperation = "source-in";
			octx.fillStyle = colors.edge;
			octx.fillRect(0, 0, cols * LAYOUT_CELL, rows * LAYOUT_CELL);
			octx.restore();
			ctx.drawImage(outlineOff, 0, 0, cols * LAYOUT_CELL, rows * LAYOUT_CELL);
		});

		// 编号：每格居中，白字带投影
		ctx.font = `700 10px ${getComputedStyle(document.body).fontFamily}`;
		ctx.textAlign = "center";
		ctx.textBaseline = "middle";
		ctx.fillStyle = colors.white;
		ctx.shadowColor = colors.numShadow;
		ctx.shadowOffsetY = 1;
		ctx.shadowBlur = 2;
		result.insts.forEach((inst, i) => {
			inst.cells.forEach((ci) => {
				const r = Math.floor(ci / cols);
				const c = ci % cols;
				ctx.fillText(
					String(i + 1),
					c * LAYOUT_CELL + LAYOUT_CELL / 2,
					r * LAYOUT_CELL + LAYOUT_CELL / 2,
				);
			});
		});
		ctx.shadowColor = "transparent";
		ctx.shadowOffsetY = 0;
		ctx.shadowBlur = 0;
	}
}

// 把最优布局画到实时布局棋盘；board 默认取当前已应用棋盘，回溯时传入历史棋盘快照
function renderLayoutSolution(result, board = boardState) {
	layoutShown = result; // 悬浮提示数据源
	hideCellTip();
	drawLayoutCanvas(result, board);
	renderLegend(result);
}

// 棋盘下方图例：编号 -> 法宝全名、五行（品质由色块颜色区分，自动换行平铺）
function renderLegend(result) {
	const df = document.createDocumentFragment();
	result.details.forEach((d, i) => {
		const p = d.p;
		const item = document.createElement("div");
		item.className = "legend-item";
		const chip = document.createElement("span");
		chip.className = "legend-chip";
		chip.style.background = QUALITY_COLOR[p.quality];
		const text = document.createElement("span");
		const name = document.createElement("span");
		name.className = "legend-name";
		name.textContent = `#${i + 1} ${p.name}`;
		const meta = document.createElement("span");
		meta.className = "legend-meta";
		meta.textContent = ` ${p.ftype}`;
		text.appendChild(name);
		text.appendChild(meta);
		item.appendChild(chip);
		item.appendChild(text);
		df.appendChild(item);
	});
	els.layoutLegend.replaceChildren(df);
}

/** 实时布局：格子悬浮提示 */
// 当前棋盘上展示的计算结果，鼠标 hover / 手指 touch 格子时显示法宝信息
let layoutShown = null;

const cellTip = document.createElement("div");
cellTip.className = "cell-tip";
cellTip.hidden = true;

function hideCellTip() {
	cellTip.hidden = true;
}

function showCellTip(cell) {
	if (!layoutShown) return;
	const d = layoutShown.details[Number(cell.dataset.inst)];
	if (!d) return;
	const p = d.p;
	const labels = ["攻击", "防御", "血量"];
	const fmt3 = (arr) => arr.map((v, j) => `${labels[j]}${fmtNum(v)}`).join("/");
	const bonusParts = [];
	for (let j = 0; j < 3; j++) {
		if (p.selfPct[j] > 0 && d.same > 0) {
			bonusParts.push(
				`自身${labels[j]}+${Math.round(p.selfPct[j] * 100 * d.same)}%`,
			);
		}
		const adjPct = d.recvDetail[j].reduce((s, rd) => s + rd.pct, 0);
		if (adjPct > 0) {
			bonusParts.push(`邻接${labels[j]}+${Math.round(adjPct)}%`);
		}
	}
	const tipLines = [
		`${p.name}（${p.ftype}·${utils.getQualityText(p.quality)}）`,
		`基础: ${fmt3(p.base)}`,
		`加成: ${bonusParts.length ? bonusParts.join("，") : "无"}`,
	];
	if (d.synergyBonus > 0) {
		const times = layoutShown.maxScore > 0 ? d.synergyBonus / layoutShown.maxScore : d.synergyBonus;
		tipLines.push(`联动: 与单格大力丸相邻，额外 +${fmtNum(times)}×常规属性满分`);
	}
	tipLines.push(`最终: ${fmt3(d.finals)}`);
	cellTip.textContent = tipLines.join("\n");
	// 先显示再测量：优先放格子上方，空间不足放下方，横向不超出视口
	cellTip.hidden = false;
	const rect = cell.getBoundingClientRect();
	const tw = cellTip.offsetWidth;
	const th = cellTip.offsetHeight;
	let left = rect.left + rect.width / 2 - tw / 2;
	left = Math.max(4, Math.min(left, window.innerWidth - tw - 4));
	let top = rect.top - th - 6;
	if (top < 4) top = rect.bottom + 6;
	cellTip.style.left = `${left}px`;
	cellTip.style.top = `${top}px`;
}

// canvas 没有格子元素，把指针坐标换算成格子，构造 showCellTip 需要的伪格子对象
function layoutCellFromPoint(clientX, clientY) {
	const canvas = els.layoutGrid.querySelector("canvas");
	if (!canvas || !layoutOwner) return null;
	const rect = canvas.getBoundingClientRect();
	const c = Math.floor((clientX - rect.left) / LAYOUT_CELL);
	const r = Math.floor((clientY - rect.top) / LAYOUT_CELL);
	if (r < 0 || c < 0 || r >= layoutDims.rows || c >= layoutDims.cols) {
		return null;
	}
	const inst = layoutOwner[r * layoutDims.cols + c];
	if (inst < 0) return null;
	return {
		dataset: { inst },
		getBoundingClientRect: () => ({
			left: rect.left + c * LAYOUT_CELL,
			top: rect.top + r * LAYOUT_CELL,
			right: rect.left + (c + 1) * LAYOUT_CELL,
			bottom: rect.top + (r + 1) * LAYOUT_CELL,
			width: LAYOUT_CELL,
			height: LAYOUT_CELL,
		}),
	};
}

function cellTipInit() {
	document.body.appendChild(cellTip);
	els.layoutGrid.addEventListener("mousemove", (e) => {
		const cell = layoutCellFromPoint(e.clientX, e.clientY);
		if (cell) showCellTip(cell);
		else hideCellTip();
	});
	els.layoutGrid.addEventListener("mouseleave", hideCellTip);
	// 触屏：点按格子显示，点按棋盘外任意处隐藏
	els.layoutGrid.addEventListener(
		"touchstart",
		(e) => {
			const t = e.touches[0];
			const cell = layoutCellFromPoint(t.clientX, t.clientY);
			if (cell) {
				e.preventDefault();
				showCellTip(cell);
			}
		},
		{ passive: false },
	);
	document.addEventListener("touchstart", (e) => {
		if (!e.target.closest(".layout-grid")) hideCellTip();
	});
}

/** 计算：启停与 Worker 消息 */
function startCalc() {
	const totalUnits = selectedBlocks.reduce((s, it) => s + it.nums, 0);
	const freeCells =
		boardState.cols * boardState.rows - boardState.disabled.size;
	if (!totalUnits) {
		logLine("已选列表为空，请先从法宝列表添加法宝", "log-sys");
		return;
	}
	if (freeCells <= 0) {
		logLine("棋盘没有可用格子，请调整棋盘设置", "log-sys");
		return;
	}

	els.logScroll.querySelectorAll(".log-line").forEach((n) => n.remove());

	const snap = buildSnapshot();
	const workerCount = engine.workerCount;
	const rule = SolverCore.SYNERGY_RULE;
	const hasRulePair =
		snap.items.some((p) => p.type === rule.type && p.name === rule.anchorName && p.quality === rule.anchorQuality) &&
		snap.items.some((p) => p.type === rule.type && p.name === rule.partnerName && SolverCore.engShapeOffsets(p.shape).area === rule.partnerArea);

	if (snap.mode === "lns") {
		logLine(
			`混合最优模式：${workerCount} 个线程退火互通最优，周期性摧毁-局部修复（LNS），取各线程已找到的最高分`,
			"log-sys",
		);
	} else {
		logLine(
			`快速求解模式：${workerCount} 个线程退火互通最优，${QUICK_SOLVE_SEC} 秒限时，取各线程已找到的最高分`,
			"log-sys",
		);
	}
	if (hasRulePair) {
		logLine(
			`定制联动：${rule.label}——每件红色真武神镯与至少一件相邻单格大力丸接触，额外加 ${rule.bonusFactor}×常规属性满分；同一件神镯只计一次，优先于填满与常规属性`,
			"log-sys",
		);
	}

	if (!engine.blobUrl) {
		engine.blobUrl = URL.createObjectURL(
			new Blob([SolverEngine.WORKER_SOURCE], { type: "application/javascript" }),
		);
	}
	engine.snap = snap;
	engine.mode = snap.mode;
	engine.best = null;
	engine.stats = {};
	engine.wbest = {};
	engine.startTime = Date.now();
	engine.workers = new Map();

	for (let w = 0; w < workerCount; w++) {
		let worker = null;
		try {
			worker = new Worker(engine.blobUrl);
			worker.onmessage = onWorkerMessage;
			worker.onerror = (err) => handleWorkerError(w, worker, err);
			engine.workers.set(w, worker);
			worker.postMessage({
				type: "start",
				wid: w,
				seed: (Date.now() ^ ((w + 1) * 2654435761)) >>> 0,
				snap,
			});
		} catch (err) {
			if (worker) {
				engine.workers.delete(w);
				try {
					worker.terminate();
				} catch {
					// 启动阶段的线程可能尚未真正运行，忽略清理失败
				}
			}
			logLine(`线程 ${w + 1} 启动失败：${err && err.message ? err.message : err}`, "log-sys");
		}
	}
	if (!engine.workers.size) {
		engine.workers = new Map();
		logLine("所有计算线程均启动失败，请检查浏览器是否支持 Web Worker", "log-sys");
		logStatus("计算失败：没有可用线程");
		return;
	}

	setCalcRunning(true);
	renderLayoutBoard();
	els.layoutLegend.replaceChildren();
	logStatus("计算中…");
	engine.statusTimer = setInterval(updateStatusLine, 1000);
	// 岛模型迁移：每 2s 把全局最优广播给落后 0.1% 以上的线程，
	// 落后线程采纳为退火新起点（Worker 侧 chunk 边界消费，自带节流）
	engine.migrateTimer = setInterval(() => {
		if (!engine.best) return;
		const g = engine.best;
		const margin = Math.max(1e-9, g.wscore * 0.001);
		engine.workers.forEach((wk, w) => {
			const wb = engine.wbest[w];
			if (wb != null && wb < g.wscore - margin) {
				wk.postMessage({ type: "adopt", score: g.wscore, layout: g.layout });
				const t = ((Date.now() - engine.startTime) / 1000).toFixed(1);
				logLine(`[${t}s] 线程 ${w + 1} 采纳全局最优`, "log-sys");
			}
		});
	}, 2000);
	// 耗时上限：到点自动停止并结算（0 表示不限）
	if (engine.timeLimitSec > 0) {
		engine.limitTimer = setTimeout(
			() =>
				stopCalc(
					`已达到耗时上限 ${engine.timeLimitSec} 秒，自动停止`,
					`已达耗时上限（${engine.timeLimitSec} 秒）`,
				),
			engine.timeLimitSec * 1000,
		);
	}
	logLine(
		`开始计算：${snap.mode === "lns" ? "混合最优" : "快速求解"}模式，目标 ${snap.fillFirst ? "填满优先" : "属性优先"}，${engine.workers.size} 线程，已选 ${totalUnits} 件，可用格 ${freeCells}，权重 攻${fmtNum(snap.weights[0])}/防${fmtNum(snap.weights[1])}/血${fmtNum(snap.weights[2])}，耗时上限 ${engine.timeLimitSec > 0 ? engine.timeLimitSec + " 秒" : "不限"}`,
		"log-sys",
	);
}

/** 单个 Worker 的错误处理：只淘汰故障线程；若已无可用线程则立刻结束，避免无限等待。 */
function handleWorkerError(wid, worker, err) {
	if (err && typeof err.preventDefault === "function") err.preventDefault();
	if (!calcState.running || engine.workers.get(wid) !== worker) return;
	engine.workers.delete(wid);
	try {
		worker.terminate();
	} catch {
		// 已退出的线程无法再 terminate，忽略即可
	}
	delete engine.stats[wid];
	delete engine.wbest[wid];
	logLine(
		`线程 ${wid + 1} 出错并已退出：${err && err.message ? err.message : "未知错误"}`,
		"log-sys",
	);
	if (!engine.workers.size) {
		stopCalc(
			"所有计算线程均已异常退出，计算终止",
			"计算失败：所有计算线程已退出",
		);
	}
}

function stopCalc(reason, statusText) {
	engine.workers.forEach((w) => w.terminate());
	engine.workers = new Map();
	clearInterval(engine.statusTimer);
	clearInterval(engine.migrateTimer);
	engine.migrateTimer = null;
	clearTimeout(engine.limitTimer);
	engine.limitTimer = null;
	setCalcRunning(false);
	const t = ((Date.now() - engine.startTime) / 1000).toFixed(1);
	logStatus(statusText || `已停止（用时 ${t}s）`);
	if (reason) logLine(reason, "log-sys");
	if (engine.best) {
		const r = engine.best.result;
		const filled = r.insts.reduce((s, ins) => s + ins.cells.length, 0);
		const freeCells =
			engine.snap.cols * engine.snap.rows - engine.snap.disabled.length;
		logLine(
			`最终解：${fmtScoreBreakdown(r)}（攻 ${fmtNum(r.totals[0])} / 防 ${fmtNum(r.totals[1])} / 血 ${fmtNum(r.totals[2])}），共 ${r.details.length} 件，占格 ${filled}/${freeCells}`,
			"log-sys",
		);
		// 历史最优只在被刷新时替换（v 不一致 = 旧口径的原始分，与归一化分不可比，直接替换）。
		// 同一问题（权重与目标模式一致）下属性分打平时，按占格数裁决：填得更满的结果更优
		const sameProblem =
			!!memBest &&
			memBest.v === 5 &&
			String(engine.snap.weights) === String(memBest.weights) &&
			!!memBest.fillFirst === !!engine.snap.fillFirst;
		const oldFilled = sameProblem
			? memBest.result.insts.reduce((s, ins) => s + ins.cells.length, 0)
			: -1;
		if (
			!sameProblem ||
			engine.best.score > memBest.score + 1e-9 ||
			(engine.best.score > memBest.score - 1e-9 && filled > oldFilled)
		) {
			memBest = captureBest();
		}
		updateRecallBtn();
		// 已选列表已入缓存时，把历史最优同步回写该方案的本地缓存
		if (activePresetKey) {
			try {
				localStorage.setItem(
					PRESET_DATA_PREFIX + activePresetKey,
					JSON.stringify({ blocks: selectedBlocks, best: memBest }),
				);
			} catch {
				// 本地存储不可用 / 超容量：仅保留内存中的历史最优
			}
		}
	} else if (!statusText || !statusText.startsWith("计算失败")) {
		logLine("未找到可行布局", "log-sys");
	}
}

function onWorkerMessage(e) {
	const m = e.data;
	if (!engine.workers.has(m.wid)) return; // 已退出/停止线程的迟到消息
	if (m.type === "best") {
		// m.score 是 Worker 内部复合分（常规属性 + 联动奖励 + 占格数 × fillW），
		// 仅用于线程间比较；展示与存档由主线程 SolverCore.engScoreLayout 全量重算。
		engine.wbest[m.wid] = m.score;
		if (!engine.best || m.score > engine.best.wscore + 1e-9) {
			const result = SolverCore.engScoreLayout(engine.snap, m.layout);
			engine.best = {
				score: result.score,
				wscore: m.score,
				layout: m.layout,
				result,
			};
			renderLayoutSolution(result);
			const filled = result.insts.reduce((s, ins) => s + ins.cells.length, 0);
			const freeCells =
				engine.snap.cols * engine.snap.rows - engine.snap.disabled.length;
			const t = ((Date.now() - engine.startTime) / 1000).toFixed(1);
			logLine(
				`[${t}s] 新最优（线程 ${m.wid + 1}）：${fmtScoreBreakdown(result)}（攻 ${fmtNum(result.totals[0])} / 防 ${fmtNum(result.totals[1])} / 血 ${fmtNum(result.totals[2])}），占格 ${filled}/${freeCells}`,
				"log-best",
			);
		}
	} else if (m.type === "status") {
		engine.stats[m.wid] = m;
	}
}

function updateStatusLine() {
	const t = ((Date.now() - engine.startTime) / 1000).toFixed(0);
	const stats = Object.values(engine.stats);
	const bestTxt = engine.best
		? `｜当前最优 ${fmtScore(engine.best.score, engine.best.result.maxScore)}`
		: "";
	const tps = stats.reduce((s, m) => s + (m.tps || 0), 0);
	const iter = stats.reduce((s, m) => s + (m.iter || 0), 0);
	if (engine.mode === "lns") {
		const rep = stats.reduce((s, m) => s + (m.repairs || 0), 0);
		logStatus(
			`退火+LNS中 ${t}s｜迭代 ${iter.toLocaleString()}（${tps.toLocaleString()}/s）｜修复 ${rep} 次${bestTxt}`,
		);
	} else {
		logStatus(
			`退火中 ${t}s｜迭代 ${iter.toLocaleString()}（${tps.toLocaleString()}/s）${bestTxt}`,
		);
	}
}

function calcInit() {
	const bindWeightInput = (ipt, key) => {
		ipt.addEventListener("change", () => {
			const val = Math.min(99, Math.max(0, Number(ipt.value) || 0));
			ipt.value = val;
			calcWeights[key] = val;
			// 权重改到与历史最优不一致时，旧结果对应的是另一个问题，作废；
			// 若改为与历史最优一致（如调回存档权重），历史最优仍有效，保留
			// （已选列表没变，与已存方案的关联保留，重算后会回写）
			if (bestIsStale()) dropBest();
		});
	};
	bindWeightInput(els.weightAtk, "atk");
	bindWeightInput(els.weightDef, "def");
	bindWeightInput(els.weightHp, "hp");

	// 填满/属性优先切换：与权重变更同理，目标变了旧结果对应的是另一个问题，作废
	els.fillFirst.addEventListener("change", () => {
		els.fillFirstText.textContent = els.fillFirst.checked
			? "填满优先"
			: "属性优先";
		if (bestIsStale()) dropBest();
	});

	// 模式切换：快速求解固定 3 秒限时且隐藏耗时上限设置；
	// 混合最优恢复用户自设的耗时上限
	const applyModeUI = () => {
		const isLns = els.modeSelect.value === "lns";
		els.timeLimitField.hidden = !isLns;
		els.timeLimitHint.hidden = !isLns;
		els.modeHint.innerHTML = `<p class="${isLns ? "" : "active"}">快速求解：${QUICK_SOLVE_SEC} 秒内给出较优布局</p><p class="${isLns ? "active" : ""}">混合最优：多算法启发式搜索，耗时越长越接近更优解（不保证全局最优）</p>`;
		engine.timeLimitSec = isLns ? lnsTimeLimitSec : QUICK_SOLVE_SEC;
	};
	els.modeSelect.addEventListener("change", applyModeUI);
	applyModeUI();

	els.recallBtn.addEventListener("click", recallBest);

	// 线程数：默认 2，范围 1~16 且不超过 max(1, 逻辑核数-1)，避免低核设备被强制开 4 线程。
	const maxWorkers = Math.min(16, Math.max(1, (navigator.hardwareConcurrency || 4) - 1));
	els.workerCount.max = maxWorkers;
	els.workerCount.min = 1;
	engine.workerCount = Math.min(engine.workerCount, maxWorkers);
	els.workerCount.value = engine.workerCount;
	els.workerMaxHint.textContent = `最大支持 ${maxWorkers} 线程（根据设备性能自动设定）`;
	els.workerCount.addEventListener("change", () => {
		const val = Math.min(
			maxWorkers,
			Math.max(1, Math.floor(Number(els.workerCount.value)) || 1),
		);
		els.workerCount.value = val;
		engine.workerCount = val;
	});

	// 耗时上限（秒）：0 表示不限，运行中锁定；仅混合最优模式可调
	els.timeLimit.addEventListener("change", () => {
		const val = Math.min(99999, Math.max(0, Number(els.timeLimit.value) || 0));
		els.timeLimit.value = val;
		lnsTimeLimitSec = val;
		engine.timeLimitSec = val;
	});

	els.calcBtn.addEventListener("click", () => {
		if (calcState.running) {
			stopCalc("用户手动停止");
		} else {
			startCalc();
		}
	});
}
