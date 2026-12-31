/**
 * 地图数据层（从 `js/map.js` 忠实迁移的纯逻辑，无 DOM、无 ECharts 依赖）。
 *
 * 这里只做「GeoJSON + 公开聚合 → 数据点 / 索引 / 包围盒」的换算，方便单测与复用；
 * 图表装配在 `src/lib/chart-options.ts`，ECharts 实例与事件在 `src/lib/map-island.ts`。
 */
import { cityKey, provinceKey } from '../../shared/regions.mjs';
import type { EChartsType } from './echarts';
import type { PublicMapPayload } from './types';
import type { GeoFeature, GeoJson } from './geo-loader';

export const CHINA_MAP_ID = 'cn/china';
export const PROVINCE_MAP_PREFIX = 'cn/';
export const REGION_SERIES_ID = 'regions';

/** ECharts 自动布局只用掉容器 80%，1.25 倍正好铺满；因此同时是初始比例与最小比例。 */
export const BASE_ZOOM = 1.25;
export const ZOOM_MAX = 8;
/** 判定平移是否越界时的容差（像素）。 */
export const ROAM_TOLERANCE_PX = 0.5;

/** 地图上的一个地区数据点（省 / 城市都走这个形状）。 */
export interface RegionPoint {
    /** 地区名，ECharts 用它匹配 GeoJSON feature 的 name。 */
    name: string;
    /** 公开人数。 */
    value: number;
    province: string;
    /** 省级视野下是城市名；全国视野下为 null。 */
    city: string | null;
    /** 全国视野下的「覆盖城市数」。 */
    cityCount: number;
    /** 有省级地图文件时可下钻；台湾 / 香港 / 澳门 / 南海为 null。 */
    drilldownFile: string | null;
    /** 下钻加载中标记。 */
    loading?: boolean;
}

export interface ProvinceCatalogEntry {
    name: string;
    file: string | null;
    point: RegionPoint | null;
}

export interface Region {
    province: string;
    city: string | null;
}

export interface MapBounds {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
}

/**
 * 归一化地区名：空串 / `'null'` / `'undefined'`（前端把 null 拼进查询串的产物）
 * 一律按「没有」处理。
 */
export function normalizeRegionToken(value: unknown): string | null {
    if (typeof value !== 'string') {
        return null;
    }

    const normalized = value.trim();
    if (!normalized || normalized === 'null' || normalized === 'undefined') {
        return null;
    }

    return normalized;
}

/** 把数据点还原成 `{ province, city }`，供详情接口与分享图使用。 */
export function getPointRegion(point: RegionPoint | null | undefined, activeProvince: string | null): Region {
    const province =
        normalizeRegionToken(point && point.province) || normalizeRegionToken(activeProvince) || normalizeRegionToken(point && point.name);

    return {
        province: province ?? '',
        city: normalizeRegionToken(point && point.city)
    };
}

export function getPointCount(point: RegionPoint | null | undefined): number {
    return Number(point && point.value ? point.value : 0);
}

// 旧 KV 和浏览器缓存仍可能带全称或同时带两种写法，显示前合并，保留未识别地区。
export function canonicalPublicData(data: PublicMapPayload): PublicMapPayload {
    const provinces: PublicMapPayload['provinces'] = Object.create(null);
    let cities = 0;
    for (const [name, source] of Object.entries(data.provinces)) {
        const province = provinceKey(name);
        const target = provinces[province] ??= { count: 0, cities: Object.create(null) };
        target.count += source.count;
        for (const [label, count] of Object.entries(source.cities)) {
            const city = cityKey(label);
            if (!Object.hasOwn(target.cities, city)) cities++;
            target.cities[city] = (target.cities[city] ?? 0) + count;
        }
    }
    return { ...data, provinces, stats: { ...data.stats, provinces: Object.keys(provinces).length, cities } };
}

/** 公开数据里某个省的聚合：人数 + 有登记的城市数。 */
export function getProvinceSummary(
    publicData: PublicMapPayload | null,
    provinceName: string | null
): { count: number; cities: number } {
    if (!provinceName) {
        return { count: 0, cities: 0 };
    }

    const summaries = (publicData && publicData.provinces) || {};
    const summary = summaries[provinceName] || null;

    return {
        count: summary ? Number(summary.count || 0) : 0,
        cities: Object.keys((summary && summary.cities) || {}).length
    };
}

/**
 * 由全国 GeoJSON 建立地区目录。
 * 只有仓库里确实带省级地图的地区才允许下钻（白名单来自 `src/lib/geo-loader.ts`）。
 */
export function buildProvinceCatalog(geoJson: GeoJson, hasFile: (filename: unknown) => boolean): Record<string, ProvinceCatalogEntry> {
    if (!geoJson || !Array.isArray(geoJson.features)) {
        throw new Error('缺少中国地图数据，请刷新页面重试。');
    }

    const catalog: Record<string, ProvinceCatalogEntry> = {};

    geoJson.features.forEach((feature: GeoFeature) => {
        const properties = feature.properties || {};
        const name = normalizeRegionToken(properties.name);
        if (!name) {
            return;
        }
        if (!catalog[name]) {
            catalog[name] = {
                name: name,
                file: null,
                point: null
            };
        }
        if (hasFile(properties.filename)) {
            catalog[name].file = String(properties.filename);
        }
    });

    return catalog;
}

/** 全国视野的数据点（每个省级区域一个）。 */
export function buildNationalPoints(
    catalog: Record<string, ProvinceCatalogEntry>,
    publicData: PublicMapPayload | null
): RegionPoint[] {
    const summaries = (publicData && publicData.provinces) || {};

    return Object.keys(catalog).map((name) => {
        const entry = catalog[name];
        const summary = summaries[name] || {};
        const point: RegionPoint =
            entry.point ||
            ({
                name: name,
                province: name,
                city: null,
                value: 0,
                cityCount: 0,
                drilldownFile: null
            } satisfies RegionPoint);

        point.value = Number(summary.count || 0);
        point.cityCount = Object.keys(summary.cities || {}).length;
        point.drilldownFile = entry.file;
        entry.point = point;

        return point;
    });
}

/** 省级视野的数据点（该省 GeoJSON 的每个市级 feature 一个）。 */
export function buildProvincePoints(
    catalog: Record<string, ProvinceCatalogEntry>,
    provinceName: string,
    provinceGeoJson: GeoJson | null,
    publicData: PublicMapPayload | null
): RegionPoint[] {
    const entry = catalog[provinceName];
    if (!entry || !entry.file || !provinceGeoJson || !Array.isArray(provinceGeoJson.features)) {
        return [];
    }

    const summaries = (publicData && publicData.provinces) || {};
    const citySummary = (summaries[provinceName] || {}).cities || {};
    const seen = new Set<string>();

    return provinceGeoJson.features.reduce<RegionPoint[]>((points, feature) => {
        const name = normalizeRegionToken((feature.properties || {}).name);
        if (!name || seen.has(name)) {
            return points;
        }
        seen.add(name);

        points.push({
            name: name,
            value: Number(citySummary[name] || 0),
            province: provinceName,
            city: name,
            cityCount: 0,
            drilldownFile: null
        });

        return points;
    }, []);
}

export function createRegionIndex(points: RegionPoint[]): Map<string, RegionPoint> {
    const index = new Map<string, RegionPoint>();
    points.forEach((point) => {
        index.set(point.name, point);
    });
    return index;
}

/** 由地区名找回数据点；找不到时也保证面板能打开（只是没有聚合人数）。 */
export function resolveRegionPoint(
    name: unknown,
    index: Map<string, RegionPoint>,
    activeProvince: string | null
): RegionPoint | null {
    const regionName = normalizeRegionToken(name);
    if (!regionName) {
        return null;
    }

    const known = index.get(regionName);
    if (known) {
        return known;
    }

    return {
        name: regionName,
        value: 0,
        province: activeProvince || regionName,
        city: activeProvince ? regionName : null,
        cityCount: 0,
        drilldownFile: null
    };
}

/** 色带图例的上限（至少 1）。 */
export function computeHeatMax(points: readonly RegionPoint[] | { forEach(cb: (value: RegionPoint) => void): void }): number {
    let max = 0;
    points.forEach((point) => {
        max = Math.max(max, Number(point.value) || 0);
    });

    return Math.max(1, Math.ceil(max));
}

export interface LegendLayout {
    length: number;
    left: number | 'center';
    bottom: number;
}

/**
 * 图例标尺的尺寸与位置（窄屏要同时避开左下 44px 的缩放控件）。
 * 读的是调用时的视口宽度，与原实现一致。
 */
export function legendLayout(viewport: number): LegendLayout {
    if (viewport < 768) {
        return {
            length: Math.max(120, Math.min(200, viewport - 200)),
            left: 56,
            bottom: 12
        };
    }

    return {
        length: Math.max(200, Math.min(340, viewport - 160)),
        left: 'center',
        bottom: 12
    };
}

/** 容器内像素坐标 → 数据坐标；越界或换算失败返回 null。 */
export function dataPointAt(chart: EChartsType, rect: DOMRect, clientX: number, clientY: number): [number, number] | null {
    let dataPoint: number[] | number;
    try {
        dataPoint = chart.convertFromPixel({ seriesIndex: 0 }, [clientX - rect.left, clientY - rect.top]);
    } catch (_error) {
        return null;
    }
    if (!Array.isArray(dataPoint) || !isFinite(dataPoint[0]) || !isFinite(dataPoint[1])) {
        return null;
    }
    return [dataPoint[0], dataPoint[1]];
}

type Vertex = [number, number];

interface RingSlice {
    name: string;
    feature: number;
    bounds: MapBounds;
    ring: Vertex[];
    edges: number[];
}

interface GeometryIndex {
    bounds: MapBounds | null;
    boxes: Array<MapBounds | null>;
    rows: RingSlice[][];
}

// 按对象缓存，避免不同挂载或测试复用同一 mapId 时读到上一个对象的几何。
const indexes = new WeakMap<GeoJson, GeometryIndex>();
const ROWS = 256;

function rowAt(bounds: MapBounds, y: number): number {
    const height = bounds.maxY - bounds.minY || 1;
    return Math.min(ROWS - 1, Math.max(0, Math.floor((y - bounds.minY) * ROWS / height)));
}

function extend(box: MapBounds | null, x: number, y: number): MapBounds {
    if (!box) return { minX: x, minY: y, maxX: x, maxY: y };
    box.minX = Math.min(box.minX, x);
    box.minY = Math.min(box.minY, y);
    box.maxX = Math.max(box.maxX, x);
    box.maxY = Math.max(box.maxY, y);
    return box;
}

/** 统一计算拖动边界、探针细扫框和射线候选边。只索引外环，保持原命中语义。 */
function geometryIndex(geo: GeoJson): GeometryIndex {
    const cached = indexes.get(geo);
    if (cached) return cached;
    const index: GeometryIndex = { bounds: null, boxes: [], rows: Array.from({ length: ROWS }, () => []) };
    const rings: Omit<RingSlice, 'edges'>[] = [];
    geo.features?.forEach((feature, i) => {
        const name = normalizeRegionToken(feature.properties?.name);
        const geometry = feature.geometry;
        const polygons = geometry?.type === 'Polygon' ? [geometry.coordinates]
            : geometry?.type === 'MultiPolygon' && Array.isArray(geometry.coordinates) ? geometry.coordinates : [];
        let box: MapBounds | null = null;
        for (const polygon of polygons) {
            if (!Array.isArray(polygon)) continue;
            for (const ring of polygon) {
                if (!Array.isArray(ring)) continue;
                let bounds: MapBounds | null = null;
                for (const [x, y] of ring) bounds = extend(bounds, x, y);
                if (!bounds) continue;
                box = extend(extend(box, bounds.minX, bounds.minY), bounds.maxX, bounds.maxY);
                if (ring === polygon[0] && name) rings.push({ name, feature: i, bounds, ring });
            }
        }
        index.boxes.push(box);
        if (box) {
            index.bounds = extend(extend(index.bounds, box.minX, box.minY), box.maxX, box.maxY);
        }
    });

    // 边可能跨行，两个端点所在的行也都包含。行内保持 feature → polygon 的原始顺序。
    const bounds = index.bounds;
    if (bounds) {
        for (const item of rings) {
            const { ring } = item;
            const first = rowAt(bounds, item.bounds.minY);
            const last = rowAt(bounds, item.bounds.maxY);
            for (let row = first; row <= last; row++) index.rows[row].push({ ...item, edges: [] });
            let previous = rowAt(bounds, ring[ring.length - 1][1]);
            for (let i = 0; i < ring.length; i++) {
                const current = rowAt(bounds, ring[i][1]);
                for (let row = Math.min(current, previous); row <= Math.max(current, previous); row++) {
                    const slices = index.rows[row];
                    slices[slices.length - 1].edges.push(i);
                }
                previous = current;
            }
        }
    }
    indexes.set(geo, index);
    return index;
}

export function getMapBounds(_mapId: string, geo: GeoJson | null): MapBounds | null {
    return geo?.features ? geometryIndex(geo).bounds : null;
}

export function featureBoxes(geo: GeoJson | null): readonly (MapBounds | null)[] {
    return geo?.features ? geometryIndex(geo).boxes : [];
}

function contains(slice: RingSlice, x: number, y: number): boolean {
    const { bounds, ring, edges } = slice;
    if (x < bounds.minX || x > bounds.maxX || y < bounds.minY || y > bounds.maxY) return false;
    let inside = false;
    for (const i of edges) {
        const a = ring[i];
        const b = ring[i === 0 ? ring.length - 1 : i - 1];
        if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) {
            inside = !inside;
        }
    }
    return inside;
}

function candidates(geo: GeoJson | null, x: number, y: number): RingSlice[] {
    if (!geo?.features || !Number.isFinite(x) || !Number.isFinite(y)) return [];
    const { bounds, rows } = geometryIndex(geo);
    if (!bounds || y < bounds.minY || y > bounds.maxY || x < bounds.minX || x > bounds.maxX) return [];
    return rows[rowAt(bounds, y)];
}

/** 保留重叠 feature（包括同名的南海诸岛），同一 feature 的多个外环只算一次。 */
export function regionNamesAtDataPoint(geo: GeoJson | null, x: number, y: number): string[] {
    const names: string[] = [];
    let lastHit = -1;
    for (const slice of candidates(geo, x, y)) {
        if (slice.feature !== lastHit && contains(slice, x, y)) {
            names.push(slice.name);
            lastHit = slice.feature;
        }
    }
    return names;
}

export function regionNameAtDataPoint(geo: GeoJson | null, x: number, y: number): string | null {
    for (const slice of candidates(geo, x, y)) {
        if (contains(slice, x, y)) return slice.name;
    }
    return null;
}
