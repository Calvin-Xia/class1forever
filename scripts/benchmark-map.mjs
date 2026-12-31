/** Local built EdgeOne fixture with demo data only. Run after build:edgeone. */
import { chromium } from 'playwright';
import { startEdgeoneFixture } from './edgeone-local.mjs';
import { readFileSync, mkdirSync } from 'node:fs';
import { build } from 'esbuild';

const { outputFiles } = await build({ entryPoints: ['src/lib/map-model.ts'], bundle: true, write: false, format: 'esm' });
const model = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
const text = readFileSync('js/china.js', 'utf8');
const geo = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf(')')));
const indexStart = performance.now();
const { minX, minY, maxX, maxY } = model.getMapBounds('cn/china', geo);
const indexMs = performance.now() - indexStart;
const grid = Array.from({ length: 6400 }, (_, i) => [
    minX + (maxX - minX) * ((i % 80) + 0.5) / 80,
    minY + (maxY - minY) * (Math.floor(i / 80) + 0.5) / 80
]);
const median = values => values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)];
function sample() {
    let hits = 0;
    const start = performance.now();
    for (const [x, y] of grid) if (model.regionNameAtDataPoint(geo, x, y)) hits++;
    return { ms: performance.now() - start, hits };
}
console.log('National point lookup', { indexMs, first: sample(), medianMs: median(Array.from({ length: 7 }, () => sample().ms)) });

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE });
const fixture = await startEdgeoneFixture();
try {
    for (const width of [1440, 390]) {
        const samples = [];
        for (let i = 0; i < 5; i++) {
            const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 960 },
                hasTouch: width === 390, isMobile: width === 390, reducedMotion: 'reduce' });
            await page.addInitScript(() => {
                document.addEventListener('map:view-change', () => {
                    requestAnimationFrame(() => { window.firstView ??= performance.now(); });
                });
            });
            page.on('pageerror', error => console.error(error.stack));
            await page.goto(fixture.url);
            await page.waitForFunction(() => window.firstView && window.__dialogsProbe && document.querySelector('#region-table-body button'));
            samples.push(await page.evaluate(async () => {
                await document.fonts.ready;
                const resources = performance.getEntriesByType('resource');
                const sum = items => items.reduce((total, item) => total + item.encodedBodySize, 0);
                const fonts = resources.filter(item => item.name.endsWith('.woff2'));
                return { viewMs: Math.round(window.firstView), fonts: fonts.length, fontBytes: sum(fonts),
                    jsBytes: sum(resources.filter(item => item.name.endsWith('.js'))),
                    resourceBytes: sum(resources), publicRequests: resources.filter(item => item.name.endsWith('/api/map/public')).length };
            }));
            if (i === 0) {
                mkdirSync('output', { recursive: true });
                await page.screenshot({ path: 'output/map-' + width + '.png', fullPage: true });
                await page.evaluate(() => window.__mapProbe.activate(window.__mapProbe.points().find(p => p.name === '浙江')));
                await page.waitForFunction(() => window.__mapProbe.read().activeProvince === '浙江');
                console.log('杭州', await page.evaluate(() => window.__mapProbe.points().find(p => p.name === '杭州').value));
            }
            await page.close();
        }
        console.log(width, samples.map(s => s.viewMs), Object.fromEntries(Object.keys(samples[0]).map(key => [key, median(samples.map(s => s[key]))])));
    }
} finally {
    fixture.stop();
    await browser.close();
}
