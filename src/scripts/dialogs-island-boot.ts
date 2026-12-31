/** Astro 外链模块在文档解析后启动，保留验收探针与开发热更新的卸载路径。 */
import { bootDialogsIsland, destroyDialogsIsland, readDialogsProbe } from '../lib/dialogs-island';

declare global {
    interface Window {
        /** 验收 / 调试探针（只读）。 */
        __dialogsProbe?: {
            read: typeof readDialogsProbe;
        };
    }
}

window.__dialogsProbe = { read: readDialogsProbe };
bootDialogsIsland();

if (import.meta.hot) {
    import.meta.hot.dispose(() => {
        destroyDialogsIsland();
        delete window.__dialogsProbe;
    });
}
