import { FONT } from './exportMath.js';

// 模板分页的页面尺寸。阅读宽高（CSS 像素）决定换行和分页，倍率只决定输出像素：倍率 = 输出宽 ÷ 阅读宽。
// 只提供竖版：从上往下阅读的回复放入横版页面时卡片几乎都要拆开；需要横版时请导出长图。
// 手机按 427 宽排版：16 px 的正文在 400 px 宽的手机上正好显示为 15 px；360 宽时并排的小卡片会挤成一两个字一行。
// [名称, 比例, 阅读宽, 阅读高, 两档输出像素]
export const ratios = [
    ['手机', '9:16', 427, 759, [[1080, 1920], [1440, 2560]]],
    ['长屏手机', '9:20', 427, 949, [[1080, 2400], [1440, 3200]]],
    ['平板', '3:4', 768, 1024, [[768, 1024], [1536, 2048]]],
];

// [名称, 输出宽, 输出高, 比例, 阅读宽]
export const formats = ratios.flatMap(([name, ratio, reading, , sizes]) =>
    sizes.map(([width, height]) => [name, width, height, ratio, reading]));

// 字号越大，阅读宽度越窄；页面像素不变。
export const withFont = (format, font) => [...format.slice(0, 4), Math.round(format[4] * FONT.normal / font)];

// 向上取到两位小数，页面右侧不留缝。
export function pageScale(format) {
    return Math.ceil(format[1] / format[4] * 100 - 1e-6) / 100;
}
