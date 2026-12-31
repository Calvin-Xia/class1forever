/** Astro 外链模块在文档解析后启动，保留验收探针与开发热更新的卸载路径。 */
import {
    activateRegion,
    bootMapIsland,
    destroyMapIsland,
    hitTestRegion,
    readBoundsPixels,
    readMapProbe,
    readProvinceWhitelist,
    readViewPoints,
    scanRegionPixels
} from '../lib/map-island';
import { getMapState, MAP_EVENT_NAMES } from '../lib/map-bridge';

declare global {
    interface Window {
        /**
         * 验收 / 调试探针（只读 + 激活入口，不暴露内部状态对象本身）。
         *
         * **这是验收脚本契约**：生产页也暴露 `__mapProbe`，外部（l3_parity /
         * Playwright 证据脚本）按这九个字段读取运行时读数。字段只能加，
         * 不能改名或删除；页面自身不依赖它（AGENTS.md「Security & Data Rules」）。
         */
        __mapProbe?: {
            read: typeof readMapProbe;
            points: typeof readViewPoints;
            activate: typeof activateRegion;
            state: typeof getMapState;
            events: typeof MAP_EVENT_NAMES;
            /** 屏幕坐标 → 地区名（与 TapFallback 同一套射线法）。 */
            hitTest: typeof hitTestRegion;
            /** 网格扫描：可点地区的屏幕坐标（验收脚本据此真点省份）。 */
            regionPixels: typeof scanRegionPixels;
            /** 当前几何包围盒的像素位置（验证拖动夹紧 / 铺满）。 */
            bounds: typeof readBoundsPixels;
            /** 白名单（31 个有省级地图文件的省份）。 */
            whitelist: typeof readProvinceWhitelist;
        };
    }
}

window.__mapProbe = {
    read: readMapProbe,
    points: readViewPoints,
    activate: (point, source) => activateRegion(point, source ?? 'probe'),
    state: getMapState,
    events: MAP_EVENT_NAMES,
    hitTest: hitTestRegion,
    regionPixels: scanRegionPixels,
    bounds: readBoundsPixels,
    whitelist: readProvinceWhitelist
};

bootMapIsland().catch(() => {
    /* 失败面板已由 map-island 显示；这里只是不让 unhandled rejection 冒到控制台顶层 */
});

if (import.meta.hot) {
    import.meta.hot.dispose(() => {
        destroyMapIsland();
        delete window.__mapProbe;
    });
}
