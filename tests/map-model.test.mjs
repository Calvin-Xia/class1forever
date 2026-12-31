import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { build } from 'esbuild';
import { normalizeStudents, buildPublicDataset, filterStudentsByRegion } from '../shared/data-model.mjs';

const bundle = await build({ entryPoints: ['src/lib/map-model.ts'], bundle: true, write: false, format: 'esm' });
const model = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
function geometry(file) {
    const text = readFileSync('js/' + file, 'utf8');
    return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf(')')));
}

test('legacy v1 records and city aliases agree across map, summary and authorized filter', () => {
    const students = normalizeStudents([['浙江省', '杭州市'], ['浙江', '杭州'], ['北京市', '海淀区'], ['四川', '成都市']]
        .map(([province, city]) => ({ name: '甲', school: '示例', province, city })));
    const raw = buildPublicDataset(students);
    assert.equal(raw.provinces['浙江省'].cities['杭州市'], 1, 'keep versioned v1 payloads reproducible');
    const data = model.canonicalPublicData(raw);
    assert.deepEqual(data.stats, { total: 4, provinces: 3, cities: 3 });
    const catalog = model.buildProvinceCatalog(geometry('china.js'), () => true);
    const points = model.buildNationalPoints(catalog, data);
    assert.equal(points.reduce((sum, p) => sum + p.value, 0), 4);
    for (const [province, city, count] of [['浙江', '杭州', 2], ['四川', '成都', 1], ['北京', '海淀区', 1]]) {
        const geo = geometry('province/' + catalog[province].file + '.js');
        const cities = model.buildProvincePoints(catalog, province, geo, data);
        assert.equal(cities.find(p => p.name === city).value, count);
        assert.equal(filterStudentsByRegion(students, { province, city }).length, count);
    }
    assert.equal(filterStudentsByRegion(students, { province: '浙江省', city: '杭州市' }).length, 2);
    assert.equal(filterStudentsByRegion(students, { province: '北京', city: '海淀' }).length, 0);
});

// Independent, exhaustive outer-ring scan kept only in tests.
function reference(geo, x, y) {
    const names = [];
    for (const { geometry, properties } of geo.features) {
        const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
        for (const [ring] of polygons) {
            let inside = false;
            for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
                const a = ring[i], b = ring[j];
                if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
            }
            if (inside) { names.push(properties.name); break; }
        }
    }
    return names;
}

test('all 32 maps match exhaustive ray casting, including exact vertices and overlapping features', () => {
    const files = ['china.js', ...readdirSync('js/province').filter(f => f.endsWith('.js')).map(f => 'province/' + f)];
    assert.equal(files.length, 32);
    for (const file of files) {
        const geo = geometry(file);
        const box = model.getMapBounds(file, geo);
        function check(x, y) {
            const names = reference(geo, x, y);
            assert.deepEqual(model.regionNamesAtDataPoint(geo, x, y), names, file);
            assert.equal(model.regionNameAtDataPoint(geo, x, y), names[0] ?? null, file);
        }
        const size = file === 'china.js' ? 80 : 16;
        for (let i = 0; i < size ** 2; i++) {
            check(box.minX + (box.maxX - box.minX) * (i % size + 0.5) / size,
                box.minY + (box.maxY - box.minY) * (Math.floor(i / size) + 0.5) / size);
        }
        for (const { geometry } of geo.features) {
            const polygon = geometry.type === 'Polygon' ? geometry.coordinates : geometry.coordinates[0];
            check(...polygon[0][0]);
        }
    }
});
