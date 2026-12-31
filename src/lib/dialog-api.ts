/** 地图和抽屉共用同源请求、错误处理与版本检查。 */
import type { DetailsPayload, ErrorPayload, PublicMapPayload } from './types';
import type { Region } from './map-model';

export interface ApiError extends Error {
    status?: number;
    payload?: ErrorPayload | null;
}

export function normalizeApiErrorMessage(error: unknown, fallback: string): string {
    if (error && typeof error === 'object') {
        const payload = (error as { payload?: { message?: unknown } }).payload;
        if (payload && typeof payload.message === 'string' && payload.message) {
            return payload.message;
        }
        const message = (error as { message?: unknown }).message;
        if (typeof message === 'string' && /[一-龥]/.test(message)) {
            return message;
        }
    }
    return fallback;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<{ data: T; release: string }> {
    const requestInit: RequestInit = Object.assign({ credentials: 'same-origin' as const, cache: 'no-store' as const }, init || {});
    const response = await fetch(url, requestInit);
    let payload: unknown = null;

    try {
        payload = await response.json();
    } catch (_error) {
        payload = null;
    }

    if (!response.ok) {
        const message =
            payload && typeof payload === 'object' && typeof (payload as { message?: unknown }).message === 'string'
                ? String((payload as { message: unknown }).message)
                : `Request failed with status ${response.status}`;
        const error: ApiError = new Error(message);
        error.status = response.status;
        error.payload = payload as ErrorPayload | null;
        throw error;
    }

    if (!payload || typeof payload !== 'object') throw new Error('响应无效，请重试。');
    return { data: payload as T, release: response.headers.get('X-Data-Release') ?? '' };
}

export async function fetchPublicData(): Promise<PublicMapPayload> {
    const { data, release } = await fetchJson<PublicMapPayload>('/api/map/public');
    return { ...data, release };
}

/** `GET /api/map/details`：按地区取明细。401 由调用方分流成「重新输入口令」。 */
export async function fetchRegionDetails(region: Region, expectedRelease: string): Promise<DetailsPayload> {
    if (!region.province) {
        throw new Error('这个地区暂时打不开，请重新点一次。');
    }

    const params = new URLSearchParams({ province: region.province });
    if (region.city) {
        params.set('city', region.city);
    }

    const { data, release } = await fetchJson<DetailsPayload>(`/api/map/details?${params.toString()}`);
    if (release !== expectedRelease) throw new Error('地图数据版本已变化，请刷新后再查看。');
    return data;
}

/** `POST /api/auth/details`：校验口令并建立会话（Cookie 由服务端下发）。 */
export async function postPassphrase(passphrase: string): Promise<void> {
    const { data } = await fetchJson<{ authenticated: boolean }>('/api/auth/details', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json; charset=utf-8'
        },
        body: JSON.stringify({ passphrase })
    });
    if (data.authenticated !== true) throw new Error('未能确认口令，请重试。');
}

/** `POST /api/auth/logout`：清除会话 Cookie（无状态签名令牌，服务端只负责清 Cookie）。 */
export async function postLogout(): Promise<void> {
    const { data } = await fetchJson<{ authenticated: boolean }>('/api/auth/logout', { method: 'POST' });
    if (data.authenticated !== false) throw new Error('退出未确认。');
}
