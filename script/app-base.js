/* 主页面基础层：DOM 引用、共享常量、展示工具、数据校验与法宝列表初始化。
 * 经典脚本按 index.html 中的顺序加载；保持顶层声明，下游模块与脚本共享全局作用域。 */
/** 数据检查 */
let errHtml = "";
const shapesErrMsg = (detail) => `SHAPES 数据有误: ${detail}`;
const blocksErrMsg = (detail) => `BLOCKS 数据有误: ${detail}`;
const doWhenInitErr = (err) => {
	console.error(err);
	errHtml += `<div style="padding: 0 2em; color: var(--color-red); font-size: 1.2em;">${err}</div>`;
};

if (!window.SHAPES || Object.keys(SHAPES).length === 0) {
	doWhenInitErr(shapesErrMsg("数据为空"));
}
if (!window.BLOCKS || Object.keys(BLOCKS).length === 0) {
	doWhenInitErr(blocksErrMsg("数据为空"));
}
if (errHtml) {
	doWhenInitErr('请按 "./README.md" 中的步骤重新生成数据文件');
	document.body.innerHTML = errHtml;
	throw new Error("数据初始化失败");
}

/** 共享常量 */
const els = {
	typeSelect: document.querySelector(".type-select"),
	blockTableEl: document.querySelector(".block-table"),
	blockTable: document.querySelector(".block-table tbody"),
	blockAttrsToggle: document.querySelector(".block-attrs-toggle"),
	blockBonusToggle: document.querySelector(".block-bonus-toggle"),
	blockQuantityToggle: document.querySelector(".block-quantity-toggle"),
	selectedTableEl: document.querySelector(".selected-block-table"),
	selectedTable: document.querySelector(".selected-block-table tbody"),
	selectedAttrsToggle: document.querySelector(".selected-attrs-toggle"),
	selectedBonusToggle: document.querySelector(".selected-bonus-toggle"),
	selectedQuantityToggle: document.querySelector(".selected-quantity-toggle"),
	clearBtn: document.querySelector(".selected-block .clear-btn"),
	leftPanel: document.querySelector(".left-panel"),
	selectedPanel: document.querySelector(".selected-block"),
	boardCols: document.querySelector(".board-cols"),
	boardRows: document.querySelector(".board-rows"),
	boardGrid: document.querySelector(".board-grid"),
	layoutGrid: document.querySelector(".layout-grid"),
	layoutPanel: document.querySelector(".layout-panel"),
	applyBoardBtn: document.querySelector(".apply-board-btn"),
	calcBtn: document.querySelector(".calc-btn"),
	modeSelect: document.querySelector(".mode-select"),
	modeHint: document.querySelector(".mode-hint"),
	fillFirst: document.querySelector(".fill-first"),
	fillFirstText: document.querySelector(".fill-first-text"),
	workerCount: document.querySelector(".worker-count"),
	workerMaxHint: document.querySelector(".worker-max-hint"),
	timeLimit: document.querySelector(".calc-time-limit"),
	timeLimitField: document.querySelector(".time-limit-field"),
	timeLimitHint: document.querySelector(".time-limit-hint"),
	recallBtn: document.querySelector(".recall-btn"),
	layoutLegend: document.querySelector(".layout-legend"),
	logScroll: document.querySelector(".log-scroll"),
	logStatus: document.querySelector(".log-status"),
	presetSelect: document.querySelector(".preset-select"),
	presetSaveBtn: document.querySelector(".preset-save-btn"),
	presetDelBtn: document.querySelector(".preset-del-btn"),
	weightAtk: document.querySelector(".weight-atk"),
	weightDef: document.querySelector(".weight-def"),
	weightHp: document.querySelector(".weight-hp"),
	statsCount: document.querySelector(".stats-count"),
	statsCells: document.querySelector(".stats-cells"),
};

// 品质：一阶(绿) -> 二阶(蓝) -> 三阶(紫) -> 四阶(金) -> 五阶(红)
const QUALITY_COLORS = ["green", "blue", "purple", "gold", "red"];
const QUALITY_NAMES = ["一", "二", "三", "四", "五"];

const utils = {
	getQualityColor: (quality) => `c-${QUALITY_COLORS[quality]}`,
	getQualityText: (quality) => `${QUALITY_NAMES[quality]}阶`,
	shape2Html: (shape, quality) => {
		const wrapper = document.createElement("div");
		const box = document.createElement("div");
		const qttColor = utils.getQualityColor(quality);

		wrapper.className = "shape-wrapper";
		box.className = "shape-box";
		wrapper.appendChild(box);

		let colMax = 0;
		shape.forEach((row) => {
			row.forEach((col, idx) => {
				const cell = document.createElement("div");
				cell.className = `shape-item ${col ? qttColor : "empty"}`;
				box.appendChild(cell);
				colMax = Math.max(colMax, idx);
			});
		});
		box.style.gridTemplateColumns = `repeat(${colMax + 1}, 1fr)`;
		return wrapper;
	},
	changeShapeColor: (wrapper, quality) => {
		const qttColor = utils.getQualityColor(quality);
		wrapper.querySelectorAll(".shape-item").forEach((item) => {
			if (item.classList.contains("empty")) return;
			item.className = `shape-item ${qttColor}`;
		});
	},
	formatAttr: (ar) => {
		const wrapper = document.createElement("div");
		[
			["攻", "c-gold", ar[0]],
			["防", "c-blue", ar[1]],
			["血", "c-red", ar[2]],
		].forEach(([label, cls, val]) => {
			const p = document.createElement("p");
			p.className = cls;
			p.textContent = `${label}: ${val}`;
			wrapper.appendChild(p);
		});
		return wrapper;
	},
	formatBonus: (bonus, val) => {
		const [type, scope] = bonus;
		const wrapper = document.createElement("div");
		if (!scope) {
			wrapper.textContent = "无";
			wrapper.className = "c-gray";
		} else {
			const typeVals = ["攻击", "防御", "血量"];
			const scopeVals = ["无", "自身", "相邻"];
			wrapper.textContent = `${scopeVals[scope]}${typeVals[type]}: ${val ?? "?"}%`;
			wrapper.className = ["c-gold", "c-blue", "c-red"][type];
		}

		return wrapper;
	},
	// 品质选择器：fixed 为 true 渲染不可调的固定品质文本（红色法宝）；
	// 否则渲染下拉框，变化时经 onChange(quality) 通知调用方自行更新
	formatQuality: (quality, values, fixed, onChange) => {
		const getClass = (qtt) =>
			`${utils.getQualityColor(qtt)} block-quantity-select`;

		if (fixed || !onChange) {
			const wrapper = document.createElement("div");
			wrapper.textContent = utils.getQualityText(quality);
			wrapper.className = `${getClass(quality)} disabled`;
			return wrapper;
		}

		const select = document.createElement("select");
		values.forEach((_, idx) => {
			const option = document.createElement("option");
			option.value = idx;
			option.text = utils.getQualityText(idx);
			select.appendChild(option);
		});
		select.value = quality;
		select.className = getClass(quality);
		select.addEventListener("change", (e) => {
			const qtt = Number(e.target.value);
			select.className = getClass(qtt);
			onChange(qtt);
		});
		return select;
	},
};

/** 初始化 */
const buildEmptyRow = (colspan, text) => {
	const line = document.createElement("tr");
	const cell = document.createElement("td");
	cell.colSpan = colspan;
	cell.className = "table-empty";
	cell.textContent = text;
	line.appendChild(cell);
	return line;
};

// 数量步进器：原生 number 增减按钮各浏览器表现不一（有的没有），统一换成自定义 − / + 按钮
// （原生 spinner 由 CSS 隐藏）；按住可连续增减；派发 input / change 事件与手动输入等价，既有监听无需改动
function numStepper(ipt) {
	if (ipt.dataset.stepped) return ipt;
	ipt.dataset.stepped = "1";
	const wrap = document.createElement("span");
	wrap.className = "num-stepper";
	ipt.parentNode.insertBefore(wrap, ipt);
	const mkBtn = (cls, text) => {
		const b = document.createElement("button");
		b.type = "button";
		b.className = `step-btn ${cls}`;
		b.textContent = text;
		// 不抢输入框焦点（移动端避免反复弹键盘）
		b.tabIndex = -1;
		return b;
	};
	const dec = mkBtn("step-dec", "−");
	const inc = mkBtn("step-inc", "+");
	wrap.append(dec, ipt, inc);
	const apply = (dir) => {
		const min = ipt.min === "" ? -Infinity : Number(ipt.min);
		const max = ipt.max === "" ? Infinity : Number(ipt.max);
		const st = Number(ipt.step) || 1;
		let v = Number(ipt.value);
		if (!Number.isFinite(v)) v = Number.isFinite(min) ? min : 0;
		v = Math.min(max, Math.max(min, v + dir * st));
		if (String(v) === ipt.value) return;
		ipt.value = v;
		ipt.dispatchEvent(new Event("input", { bubbles: true }));
		ipt.dispatchEvent(new Event("change", { bubbles: true }));
	};
	[
		[dec, -1],
		[inc, 1],
	].forEach(([btn, dir]) => {
		let delay = 0;
		let timer = 0;
		const stop = () => {
			clearTimeout(delay);
			clearInterval(timer);
			delay = timer = 0;
		};
		btn.addEventListener("pointerdown", (e) => {
			// 阻止按钮抢焦点 / 触发页面滚动
			e.preventDefault();
			stop();
			apply(dir);
			delay = setTimeout(() => {
				timer = setInterval(() => apply(dir), 90);
			}, 400);
		});
		["pointerup", "pointerleave", "pointercancel"].forEach((t) =>
			btn.addEventListener(t, stop),
		);
	});
	return ipt;
}

function typeSelectInit() {
	const df = document.createDocumentFragment();
	const types = Object.keys(BLOCKS);
	types.forEach((type) => {
		const option = document.createElement("option");
		option.value = type;
		option.text = type;
		df.appendChild(option);
	});
	els.typeSelect.appendChild(df);

	els.typeSelect.addEventListener("change", (e) => {
		blockTableInit(e.target.value);
	});

	els.typeSelect.value = types[0];
	blockTableInit(types[0]);
}

function blockTableInit(type) {
	const blockObj = BLOCKS[type];
	const df = document.createDocumentFragment();

	// 构建一行法宝数据：values 统一为二维数组（按品质索引），红色法宝只有一档数据，fixed 为 true
	const buildLine = (name, shape, values, bonus, fixed) => {
		const line = document.createElement("tr");
		const cells = Array.from({ length: 7 }, () => {
			const cell = document.createElement("td");
			line.appendChild(cell);
			return cell;
		});
		// 移动端卡片布局的字段名（样式见 style.main.css 卡片媒体查询）；
		// 名称作卡片标题、操作按钮作操作行，无需字段标签
		const labels = ["", "形状", "基础属性", "加成", "品质", "数量", ""];
		cells.forEach((cell, i) => {
			if (labels[i]) cell.dataset.label = labels[i];
		});

		let quality = fixed ? 4 : 3;
		const getAttrs = () => (fixed ? values[0] : values[quality]);

		cells[0].textContent = name;
		cells[1].appendChild(utils.shape2Html(shape, quality));
		cells[2].appendChild(utils.formatAttr(getAttrs()));
		cells[3].appendChild(utils.formatBonus(bonus, getAttrs()[3]));
		cells[4].appendChild(
			utils.formatQuality(quality, values, fixed, (qtt) => {
				quality = qtt;
				utils.changeShapeColor(cells[1], qtt);
				cells[2].replaceChildren(utils.formatAttr(getAttrs()));
				cells[3].replaceChildren(utils.formatBonus(bonus, getAttrs()[3]));
				ipt.value = 1;
			}),
		);

		const ipt = document.createElement("input");
		const btn = document.createElement("button");

		ipt.className = "num-input";
		ipt.type = "number";
		ipt.min = 1;
		ipt.value = 1;
		ipt.addEventListener("change", () => {
			ipt.value = Math.max(1, Number(ipt.value) || 1);
		});
		btn.className = "btn-primary";
		btn.textContent = "添加";

		cells[5].appendChild(ipt);
		numStepper(ipt);
		cells[6].appendChild(btn);

		btn.addEventListener("click", () => {
			addSelectedBlock({
				name,
				type,
				shape,
				bonus,
				values,
				fixed,
				quality,
				nums: Math.max(1, Number(ipt.value) || 1),
			});
		});

		return line;
	};

	Object.entries(blockObj.normal || {}).forEach(([name, detail]) => {
		df.appendChild(
			buildLine(name, detail.shape, detail.value, detail.bonus, false),
		);
	});

	Object.entries(blockObj.red || {}).forEach(([name, detail]) => {
		df.appendChild(
			buildLine(name, detail.shape, [detail.value], detail.bonus, true),
		);
	});

	els.blockTable.innerHTML = "";
	if (!df.childNodes.length) {
		df.appendChild(buildEmptyRow(7, "该属性暂无法宝数据"));
	}
	els.blockTable.appendChild(df);
}
