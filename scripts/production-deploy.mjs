import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { syncDualAssets } from './sync-dual-assets.mjs';
import { queryDns, isPublicIpv4 } from './geodns-preflight.mjs';
import toolEnvironment from './local-tool-env.cjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const WORK = path.join(ROOT, '.wrangler/production');
/** 最近进入的阶段（含「刚打印 publishing、还没写 result.json」的那一步），失败时写进证据。 */
let lastPhase = null;
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/production.json'), 'utf8'));
/* 仓库地址从 package.json 派生，避免在脚本里再硬编码一份 git remote（workflow 里那份只用于
   发布前的并发判定，这里是发布中的第二次判定，两者必须指向同一个仓库）。 */
const REPOSITORY = String(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).repository?.url || '')
    .replace(/^git\+/, '').replace(/\.git$/, '');
const transportAddresses = new Map();
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const check = (condition, code) => { if (!condition) throw new Error(code); };
const read = name => JSON.parse(fs.readFileSync(path.join(WORK, name), 'utf8'));
const write = (name, value) => fs.writeFileSync(path.join(WORK, name), JSON.stringify(value, null, 2) + '\n');

/** 当前远端 main 的提交 SHA；查询失败返回 null（调用方据此中止，绝不当作「没变化」）。 */
export function remoteMainSha() {
    if (!REPOSITORY) return null;
    const result = spawnSync('git', ['ls-remote', `${REPOSITORY}.git`, 'refs/heads/main'], {
        cwd: ROOT, encoding: 'utf8', timeout: 60000, env: toolEnvironment.localToolEnvironment()
    });
    if (result.error || result.status !== 0) return null;
    return (result.stdout || '').trim().split(/\s+/)[0] || null;
}

/* 下面三个断言从 deploy() 里拆出来单独导出：它们是纯函数，负例可以在 tests/ 里直接跑，
   不必真连 Cloudflare / EdgeOne。 */
export function assertProductionEnvironment(environment) {
    check(environment.GITHUB_ACTIONS === 'true' && environment.GITHUB_REF === 'refs/heads/main'
        && /^[a-f0-9]{40}$/.test(environment.GITHUB_SHA || ''), 'PRODUCTION_REQUIRES_MAIN_GITHUB_ACTIONS');
}

export function assertMainNotSuperseded(remoteSha, expectedSha) {
    check(typeof remoteSha === 'string' && remoteSha.length > 0, 'MAIN_SHA_UNAVAILABLE');
    check(remoteSha === expectedSha, 'MAIN_SUPERSEDED_BEFORE_DEPLOY');
}

export function assertUnchangedSincePrepare(current, before, code) {
    check(isDeepStrictEqual(current, before), code);
}

export function assertEdgeoneProductionUnchanged(expected, current) {
    check(Boolean(expected) && current === expected, 'EDGEONE_PRODUCTION_DEPLOYMENT_CHANGED');
}

export function validateManifest(manifest) {
    check(manifest?.schema === 1 && Array.isArray(manifest.files) && manifest.files.length > 0 && manifest.files.length <= 10000, 'INVALID_PUBLIC_ASSET_MANIFEST');
    const seen = new Set();
    for (const file of manifest.files) {
        check(typeof file.name === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|css)$/.test(file.name) && !file.name.includes('..') && /^[a-f0-9]{64}$/.test(file.sha256) && !seen.has(file.name), 'INVALID_PUBLIC_ASSET_ENTRY');
        seen.add(file.name);
    }
    return manifest;
}

export function validatePreviousPage(html, previous) {
    // Only actual markup references resources; comments may document placeholder URLs.
    const markup = html.replace(/<!--[\s\S]*?-->/g, '');
    for (const match of markup.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) check(/\bsrc="\/(?!\/)/.test(match[1]) && match[2].trim() === '', 'EXISTING_PAGE_SCRIPT_UNSAFE');
    for (const match of markup.matchAll(/\/_astro\/([A-Za-z0-9_.-]+)/g)) check(previous.files.some(file => file.name === match[1]), 'EXISTING_PAGE_NOT_IN_PREVIOUS_MANIFEST');
}

export function deploymentCandidate(built, state, root = ROOT) {
    check(built.name === config.worker && /^[A-Za-z0-9_]{1,64}$/.test(state.release || '') && state.sessionNamespace === config.sessionNamespace && state.dataNamespace === config.dataNamespace, 'PRODUCTION_BINDINGS_MISMATCH');
    check(state.workersDev === true && state.previews === true, 'EXISTING_WORKER_ENTRY_DISABLED');
    check(isDeepStrictEqual(state.routes.filter(x => x.script === config.worker).map(x => x.pattern).sort(), [...config.routes].sort()), 'PRODUCTION_ROUTES_MISMATCH');
    const candidate = structuredClone(built);
    for (const key of ['configPath', 'userConfigPath', 'topLevelName', 'definedEnvironments']) delete candidate[key];
    candidate.account_id = config.accountId;
    candidate.main = path.resolve(root, 'dist/server', built.main);
    candidate.assets.directory = path.resolve(root, 'dist/server', built.assets.directory);
    candidate.workers_dev = state.workersDev; candidate.preview_urls = state.previews;
    candidate.routes = config.routes.map(pattern => ({ pattern, zone_id: config.zoneId }));
    candidate.kv_namespaces = candidate.kv_namespaces.map(binding => binding.binding === 'SESSION' ? { ...binding, id: state.sessionNamespace } : binding);
    check(candidate.kv_namespaces.some(x => x.binding === 'SESSION') && candidate.kv_namespaces.some(x => x.binding === 'CLASS_MAP_DATA' && x.id === state.dataNamespace), 'BUILT_KV_BINDINGS_MISMATCH');
    candidate.vars = { ...candidate.vars, DATA_RELEASE_ID: state.release };
    return candidate;
}

// Failure-order tests exercise this exact connected-deployment sequence.
export async function coordinatedDeploy(actions) {
    await actions.edgeoneCompatibility();
    await actions.verifyEdgeoneAssets();
    await actions.cloudflare();
    await actions.verifyCloudflareAssets();
    await actions.edgeoneFinal();
    await actions.verifyFinal();
}

/* 读取函数都接受一个可注入的 API 实现（默认就是走真实 HTTPS 的 cfApi / eoApi）：
   这样 tests/ 可以用固定 payload 验证「派生出什么」与「守卫在什么时候中止」，
   而不是把生产网络或真实账号拖进单元测试。 */
export async function cloudflareState(api = cfApi) {
    const base = `/accounts/${config.accountId}/workers/scripts/${config.worker}`;
    const [settings, routes, entry, deployments] = await Promise.all([api(base + '/settings'), api(`/zones/${config.zoneId}/workers/routes`), api(base + '/subdomain'), api(base + '/deployments')]);
    const binding = name => settings.bindings.find(x => x.name === name);
    const release = binding('DATA_RELEASE_ID')?.text;
    check(typeof release === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(release), 'ACTIVE_DATA_RELEASE_MISSING');
    check(['DETAILS_PASSPHRASE', 'DETAILS_SESSION_SECRET'].every(name => binding(name)?.type === 'secret_text'), 'EXISTING_SECRETS_MISSING');
    return { release, routes: routes.map(x => ({ pattern: x.pattern, script: x.script })).sort((a, b) => a.pattern.localeCompare(b.pattern)), sessionNamespace: binding('SESSION')?.namespace_id, dataNamespace: binding('CLASS_MAP_DATA')?.namespace_id, workersDev: entry.enabled, previews: entry.previews_enabled, version: deployments.deployments[0].versions[0].version_id };
}

export async function edgeoneProject(api = eoApi) {
    const j = await api('DescribePagesProjects', { Filters: [{ Name: 'ProjectId', Values: [config.edgeoneProjectId] }], Offset: 0, Limit: 10 });
    const project = j.Projects?.find(x => x.ProjectId === config.edgeoneProjectId);
    check(project?.Name === config.edgeoneProject && project.Area === 'global', 'EXISTING_EDGEONE_PROJECT_MISMATCH'); return project;
}

/** 当前生效的 EdgeOne Production 部署 ID：prepare 记基线、发布中查漂移都用它。 */
export async function edgeoneProductionDeployment(api = eoApi) {
    const page = await api('DescribePagesDeployments', { ProjectId: config.edgeoneProjectId, Offset: 0, Limit: 100, OrderBy: 'CreatedOn', Order: 'Desc' });
    const production = (page.Deployments || []).find(x => x.Env === 'Production');
    check(production?.DeploymentId, 'EXISTING_EDGEONE_PRODUCTION_MISSING');
    return production.DeploymentId;
}

const probeHeaders = { 'User-Agent': 'classmap-production-ci/1.0', Accept: '*/*' };
/* 控制面读取的超时与重试。20 s 对「刚发布完的 EO 控制面」偏紧（部署后列部署往往要十几秒），
   而且瞬时 5xx/网络抖动会让整个非原子切换在第一个阶段就中止；只读调用重试是安全的，
   破坏性动作（CLI 发布）绝不重试。 */
const API_TIMEOUT_MS = 45000;
const API_RETRY_ATTEMPTS = 3;
const API_RETRY_DELAYS_MS = [500, 1000];

/** 只读控制面调用的有界重试：最后一次仍失败就抛出（保留分类码）。 */
async function withReadRetry(operation) {
    let lastError;
    for (let attempt = 0; attempt < API_RETRY_ATTEMPTS; attempt += 1) {
        try {
            return await operation();
        } catch (error) {
            lastError = error;
            if (attempt < API_RETRY_ATTEMPTS - 1) await new Promise(resolve => setTimeout(resolve, API_RETRY_DELAYS_MS[attempt] || 1000));
        }
    }
    throw lastError;
}

/** 传输失败的分类码：超时与不可达分开，便于从 result.json 直接判断是平台慢还是网络不通。 */
function transportCode(prefix, error) {
    return prefix + (error && error.name === 'TimeoutError' ? 'TIMEOUT' : 'UNREACHABLE');
}

async function cfApi(suffix) {
    check(process.env.CLOUDFLARE_API_TOKEN, 'MISSING_CLOUDFLARE_API_TOKEN');
    if (process.env.CLOUDFLARE_ACCOUNT_ID) check(process.env.CLOUDFLARE_ACCOUNT_ID === config.accountId, 'CLOUDFLARE_ACCOUNT_MISMATCH');
    return withReadRetry(async () => {
        let response;
        try {
            response = await fetch('https://api.cloudflare.com/client/v4' + suffix, { headers: { Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` }, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
        } catch (error) {
            throw new Error(transportCode('CLOUDFLARE_API_', error));
        }
        let payload;
        try {
            payload = await response.json();
        } catch (_error) {
            throw new Error(`CLOUDFLARE_API_INVALID_BODY_${response.status}`);
        }
        check(response.ok && payload.success, `CLOUDFLARE_API_${response.status}`);
        return payload.result;
    });
}

export async function eoApi(Action, fields) {
    check(process.env.EDGEONE_API_TOKEN, 'MISSING_EDGEONE_API_TOKEN');
    return withReadRetry(async () => {
        let response;
        try {
            response = await fetch('https://pages-api.cloud.tencent.com/v1', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.EDGEONE_API_TOKEN}` }, body: JSON.stringify({ Action, ...fields }), signal: AbortSignal.timeout(API_TIMEOUT_MS) });
        } catch (error) {
            throw new Error(transportCode('EDGEONE_API_', error));
        }
        let payload;
        try {
            payload = await response.json();
        } catch (_error) {
            throw new Error(`EDGEONE_API_INVALID_BODY_${response.status}`);
        }
        check(response.ok && payload.Data?.Response && !payload.Data.Response.Error, `EDGEONE_API_${response.status}`);
        return payload.Data.Response;
    });
}

export function responseDiagnostic(platform, response) {
    const html = response.bytes.toString('utf8');
    return { platform, status: response.status, server: response.headers.server,
        cache: response.headers['cache-control'], contentType: response.headers['content-type'],
        challenge: response.headers['cf-mitigated'], ray: response.headers['cf-ray'],
        errorCode: html.match(/(?:error code:|error-code">)\s*(\d{4})/i)?.[1] };
}

async function request(platform, pathname, headers = probeHeaders) {
    const target = platform === 'cloudflare' ? config.cloudflareTarget : config.edgeoneTarget;
    if (!transportAddresses.has(target)) {
        const dns = await queryDns('google', target, 'A');
        const address = dns.Answer?.find(x => x.type === 1 && isPublicIpv4(x.data))?.data;
        check(address, 'PLATFORM_PUBLIC_ADDRESS_UNAVAILABLE');
        transportAddresses.set(target, address);
    }
    const address = transportAddresses.get(target);
    return new Promise((resolve, reject) => {
        const req = https.get({ hostname: config.host, servername: config.host, path: pathname, headers, agent: false, rejectUnauthorized: true,
            lookup: (_h, options, cb) => options.all ? cb(null, [{ address, family: 4 }]) : cb(null, address, 4) }, response => {
            const buffers = []; response.on('data', bytes => buffers.push(bytes));
            response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, bytes: Buffer.concat(buffers) }));
        });
        req.setTimeout(20000, () => req.destroy(new Error('EDGEONE_REQUEST_TIMEOUT'))); req.on('error', reject);
    });
}

async function publicData(platform) {
    const r = await request(platform, '/api/map/public');
    console.log(JSON.stringify({ phase: 'public-api-preflight', ...responseDiagnostic(platform, r) }));
    check(r.status === 200 && r.headers['cache-control'] === 'no-store', 'PUBLIC_API_UNAVAILABLE');
    const data = JSON.parse(r.bytes); check(data.detailModeAvailable === true, 'DETAIL_AUTH_UNAVAILABLE');
    return { release: r.headers['x-data-release'], data };
}

async function diagnoseTransport() {
    for (const [platform, headers, caller] of [['cloudflare', {}, 'missing-user-agent'], ['cloudflare', probeHeaders, 'identified-ci'], ['edgeone', probeHeaders, 'identified-ci']]) {
        const response = await request(platform, '/api/map/public', headers);
        console.log(JSON.stringify({ phase: 'transport-diagnostic', caller, ...responseDiagnostic(platform, response) }));
    }
}

async function parallelFiles(files, operation) {
    for (let index = 0; index < files.length; index += 6) await Promise.all(files.slice(index, index + 6).map(operation));
}

async function prepare() {
    fs.mkdirSync(WORK, { recursive: true });
    const [state, project, cfPublic, eoPublic, eoProduction] = await Promise.all([cloudflareState(), edgeoneProject(), publicData('cloudflare'), publicData('edgeone'), edgeoneProductionDeployment()]);
    check(state.release === cfPublic.release && state.release === eoPublic.release && isDeepStrictEqual(cfPublic.data, eoPublic.data), 'PLATFORM_DATA_OR_RELEASE_DIFFER');
    const built = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist/server/wrangler.json'), 'utf8'));
    write('wrangler.json', deploymentCandidate(built, state));
    const active = await request('cloudflare', '/deployment-assets.json');
    let previous;
    if (active.status === 404) {
        previous = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/production-assets-bootstrap.json'), 'utf8'));
        const deployments = await eoApi('DescribePagesDeployments', { ProjectId: config.edgeoneProjectId, Offset: 0, Limit: 1, OrderBy: 'CreatedOn', Order: 'Desc' });
        check(state.version === previous.workerVersion && deployments.Deployments?.[0]?.DeploymentId === previous.edgeoneDeployment, 'BOOTSTRAP_DEPLOYMENT_DRIFT');
    } else { check(active.status === 200, 'PREVIOUS_ASSET_MANIFEST_UNAVAILABLE'); previous = JSON.parse(active.bytes); }
    validateManifest(previous);
    const archive = path.join(WORK, 'previous'); fs.mkdirSync(archive, { recursive: true });
    await parallelFiles(previous.files, async file => {
        const r = await request('cloudflare', '/_astro/' + file.name);
        check(r.status === 200 && digest(r.bytes) === file.sha256, 'PREVIOUS_PUBLIC_ASSET_MISMATCH');
        fs.writeFileSync(path.join(archive, file.name), r.bytes);
    });
    const cfAssets = path.join(ROOT, 'dist/client/_astro'), eoAssets = path.join(ROOT, 'dist-edgeone/static/_astro');
    syncDualAssets(cfAssets, archive); syncDualAssets(cfAssets, eoAssets);
    const manifest = validateManifest({ schema: 1, files: fs.readdirSync(cfAssets).sort().map(name => ({ name, sha256: digest(fs.readFileSync(path.join(cfAssets, name))) })) });
    for (const directory of ['dist/client', 'dist-edgeone/static']) fs.writeFileSync(path.join(ROOT, directory, 'deployment-assets.json'), JSON.stringify(manifest) + '\n');
    write('assets.json', manifest);
    const oldPage = await request('edgeone', '/');
    check(oldPage.status === 200 && /<html\b/i.test(oldPage.bytes.toString()), 'EXISTING_EDGEONE_PAGE_MISSING');
    validatePreviousPage(oldPage.bytes.toString(), previous);
    fs.writeFileSync(path.join(WORK, 'previous-index.html'), oldPage.bytes);
    write('before.json', { cloudflare: state, edgeoneProjectId: project.ProjectId, edgeoneProductionDeployment: eoProduction, public: cfPublic, previousFiles: previous.files.length, retainedFiles: manifest.files.length });
    console.log(JSON.stringify({ prepared: true, release: state.release, previousFiles: previous.files.length, retainedFiles: manifest.files.length, cloudWrites: false }));
}

export function stageCompatibility(root = ROOT) {
    const work = path.join(root, '.wrangler/production');
    // The CLI recognizes precompiled output by the literal .edgeone basename.
    const compatibility = path.join(work, 'edgeone-compatibility/.edgeone');
    check(!fs.existsSync(compatibility), 'COMPATIBILITY_PACKAGE_ALREADY_EXISTS');
    fs.cpSync(path.join(root, 'dist-edgeone/.edgeone'), compatibility, { recursive: true });
    fs.copyFileSync(path.join(work, 'previous-index.html'), path.join(compatibility, 'assets/index.html'));
    check(fs.existsSync(path.join(compatibility, 'edge-functions/index.js')), 'COMPATIBILITY_API_MISSING');
    console.log('Compatibility package prepared with previous public HTML and retained/new public chunks.');
}

function runCli(script, args, extraEnvironment, label) {
    /* 不注入任何 stdin：CLI 一旦需要交互确认（例如项目不存在要隐式创建）就会读到 EOF 而
       直接失败 —— 一个连错项目的部署不该靠我们替它按 `y` 通过。--token 仍是 CLI 唯一已知的
       非交互凭据接口，其取值会在下面的日志脱敏里被替换掉。 */
    const child = spawnSync(process.execPath, [script, ...args], { cwd: ROOT, env: toolEnvironment.localToolEnvironment({ CI: '1', ...extraEnvironment }), encoding: 'utf8', windowsHide: true, timeout: 240000, maxBuffer: 4000000 });
    let output = (child.stdout || '') + '\n' + (child.stderr || '');
    /* 脱敏覆盖：两个部署 Token 的整串值（CLI 可能把 --token 的取值回显进错误/日志），
       以及 EO 授权 URL 里的 eo_token 查询参数。 */
    for (const secret of [process.env.CLOUDFLARE_API_TOKEN, process.env.EDGEONE_API_TOKEN].filter(Boolean)) output = output.replaceAll(secret, 'REDACTED');
    output = output.replace(/eo_token=[^&"\s]+/g, 'eo_token=REDACTED');
    fs.writeFileSync(path.join(WORK, label + '.private.log'), output);
    if (child.status !== 0) {
        /* 只打印过滤后的行；过滤后为空时至少把「CLI 到底有没有失败、以什么方式失败」写出来 ——
           否则一个非零退出会跟后面的读回校验失败长得一模一样（2026-10-16 的线上失败就无法区分）。 */
        const filtered = output.split('\n').filter(line => /error|permission|authentication|unauthorized|forbidden|code:/i.test(line)).join('\n').slice(-2000);
        if (filtered.trim()) console.error(filtered);
        else console.error(JSON.stringify({ phase: label, status: 'cli-failed', exit: child.status, signal: child.signal || null, spawnError: (child.error && child.error.code) || null }));
    }
    check(child.status === 0, label.toUpperCase().replaceAll('-', '_') + '_FAILED'); return output;
}

/** 发布一个已编译的 EO 包并读回校验（导出以便单元测试注入 describe/run/verifyProject）。 */
export async function deployEdgeone(directory, label, environment = 'production', dependencies = {}) {
    const { verifyProject = edgeoneProject, describe = eoApi, run = runCli } = dependencies;
    await verifyProject(); // Never allow CLI's implicit project creation.
    check(process.env.EDGEONE_CLI_ENTRY && fs.existsSync(process.env.EDGEONE_CLI_ENTRY), 'EDGEONE_CLI_MISSING');
    console.log(JSON.stringify({ phase: label, status: 'publishing', projectId: config.edgeoneProjectId }));
    lastPhase = label;
    check(path.basename(directory) === '.edgeone', 'EDGEONE_PRECOMPILED_DIRECTORY_REQUIRED');
    const output = run(process.env.EDGEONE_CLI_ENTRY, ['makers', 'deploy', directory, '--name', config.edgeoneProject, '--token', process.env.EDGEONE_API_TOKEN, '--env', environment, '--skip-ai-gateway-sync', '--json'], {}, label);
    const id = output.match(/"deploymentId":"([a-z0-9]+)"/)?.[1]; check(id, 'EDGEONE_DEPLOYMENT_ID_MISSING');
    const live = await describe('DescribePagesDeployments', { ProjectId: config.edgeoneProjectId, Offset: 0, Limit: 5, OrderBy: 'CreatedOn', Order: 'Desc' });
    /* 曾经这里直接 `live.Deployments.some(...)`：控制面偶尔回一个没有 Deployments 数组的
       响应，于是 TypeError 被顶层 catch 归类成不可诊断的 PRODUCTION_DEPLOY_FAILED
       （2026-10-16 那次线上发布就是死在这里，而 CLI 其实已经发布成功）。显式守卫，
       让「响应形状不对」变成可分类、可重试的 EDGEONE_DEPLOYMENTS_MISSING。 */
    const deployments = Array.isArray(live?.Deployments) ? live.Deployments : null;
    check(deployments, 'EDGEONE_DEPLOYMENTS_MISSING');
    const deployment = deployments.find(x => x.DeploymentId === id);
    check(deployment?.Status === 'Success' && deployment.Env === (environment === 'preview' ? 'Preview' : 'Production'), 'EDGEONE_DEPLOYMENT_NOT_SUCCESS');
    console.log(JSON.stringify({ phase: label, deploymentId: id, projectId: config.edgeoneProjectId }));
    if (environment === 'preview') {
        const result = output.split(/\r?\n/).filter(line => line.startsWith('{')).map(line => { try { return JSON.parse(line); } catch { return {}; } }).find(x => x.deploymentId === id);
        check(result?.url && deployment.PreviewUrl, 'EDGEONE_PREVIEW_URL_MISSING');
        check(result.projectId === config.edgeoneProjectId, 'EDGEONE_PREVIEW_PROJECT_MISMATCH');
        // Makers 的预览域名会变化。只信任本项目这条成功 Preview 记录指定的主机，
        // 不接受 CLI 在 PreviewUrl 缺失时回退到生产域名，也不记录带签名的 URL。
        const host = deployment.PreviewUrl.replace(/^https:\/\//, '').replace(/\/$/, '');
        const base = URL.parse(result.url);
        const prefix = `${config.edgeoneProject}-${id}.`;
        check((host === prefix + 'edgeone.cool' || host === prefix + 'edgeone.run') &&
            base?.origin === `https://${host}` && !base.username && !base.password &&
            base.pathname === '/' && !base.hash, 'EDGEONE_PREVIEW_HOST_MISMATCH');
        // runCli 的输出用于落盘，查询参数已脱敏。重新为受信主机申请临时签名，
        // 不依赖 CLI 在不同区域是否附带签名，也不把真实签名传回日志路径。
        const access = await describe('DescribePagesEncipherToken', { Text: host });
        check(access?.Token && access.Timestamp, 'EDGEONE_PREVIEW_ACCESS_MISSING');
        base.search = new URLSearchParams({ eo_token: access.Token, eo_time: String(access.Timestamp) });
        return { id, url: base.href };
    }
    return id;
}

// 兼容包与最终包共用 JS、CSS 和 API，只有首页本身能证明切换完成。
export function assertEdgeonePage(response, expected, { preview = false } = {}) {
    check(response.status === 200, 'EDGEONE_PAGE_UNAVAILABLE');
    if (response.bytes.equals(expected)) return;
    // Makers 临时域会在 </head> 前插入这一个固定标签。仅预览允许这个精确变体。
    const marker = '<script defer src="https://cdnstatic.tencentcs.com/edgeone/pages/assets/unified.js" data-set=""></script>';
    check(preview && response.bytes.equals(Buffer.from(expected.toString('utf8').replace('</head>', marker + '</head>'))),
        'EDGEONE_PAGE_BUILD_MISMATCH');
}

function expectedEdgeonePage() {
    return fs.readFileSync(path.join(ROOT, 'dist-edgeone/.edgeone/assets/index.html'));
}

// 已校验的签名 URL 在部分预览域会先换取平台 Cookie。只在本次请求内使用，
// 禁止跳到其他来源或资源，也不把签名、Location 和 Cookie 写进日志。
export async function previewGet(base, pathname, send = fetch) {
    const url = new URL(base);
    url.pathname = pathname;
    const request = (target, headers) => send(target, {
        headers, redirect: 'manual', signal: AbortSignal.timeout(20000)
    });
    let response = await request(url, probeHeaders);
    if (response.status === 302) {
        await response.body?.cancel();
        const location = response.headers.get('location');
        const next = location && URL.parse(location, url);
        check(next && next.origin === url.origin && next.protocol === 'https:' &&
            next.pathname === pathname && !next.username && !next.password, 'EDGEONE_PREVIEW_REDIRECT_MISMATCH');
        const cookie = response.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ');
        check(cookie, 'EDGEONE_PREVIEW_COOKIE_MISSING');
        response = await request(next, { ...probeHeaders, Cookie: cookie });
        check(response.status !== 302, 'EDGEONE_PREVIEW_REDIRECT_LOOP');
    }
    return { status: response.status, headers: Object.fromEntries(response.headers), bytes: Buffer.from(await response.arrayBuffer()) };
}

// 控制面 Success 先于边缘就绪。只重读暂时缺失的资源或已知的兼容首页，
// 内容不符、鉴权失败和其他异常仍由调用方立即判定。绝不重发部署命令。
export async function readEdgeoneResource(get, previousPage, delays = ASSET_VERIFY_DELAYS_MS) {
    let response = await get();
    for (const delay of delays.slice(1)) {
        const stale = response.status === 200 && previousPage && response.bytes.equals(previousPage);
        if (response.status !== 404 && !stale) break;
        console.log(JSON.stringify({ phase: 'edgeone-read-retry', status: response.status, delay }));
        await new Promise(resolve => setTimeout(resolve, delay));
        response = await get();
    }
    return response;
}

async function verifyPreview() {
    const deployment = await deployEdgeone(path.join(ROOT, 'dist-edgeone/.edgeone'), 'edgeone-preview', 'preview');
    const get = pathname => readEdgeoneResource(() => previewGet(deployment.url, pathname));
    const before = read('before.json');
    const response = await get('/api/map/public');
    check(response.status === 200 && response.headers['cache-control'] === 'no-store' && response.headers['x-data-release'] === before.public.release && isDeepStrictEqual(JSON.parse(response.bytes), before.public.data), `PREVIEW_PUBLIC_API_MISMATCH status=${response.status}`);
    assertEdgeonePage(await get('/'), expectedEdgeonePage(), { preview: true });
    const manifest = await get('/deployment-assets.json');
    check(manifest.status === 200 && isDeepStrictEqual(JSON.parse(manifest.bytes), read('assets.json')), 'PREVIEW_MANIFEST_MISMATCH');
    console.log(JSON.stringify({ phase: 'edgeone-preview', deploymentId: deployment.id, runtimeVerified: true }));
}

/**
 * 发布后读回资产的有界重试参数。
 *
 * 为什么必须重试：EO 兼容部署在被控制面确认后，新 chunk **还要一段时间才传播到边缘**。
 * 线上实测：成功 run 是「确认 → 读回通过」间隔 33.1 秒；失败 run 只有 **0.54 秒**就逐个读回，
 * 于是 `LIVE_ASSET_BYTES_MISMATCH_EDGEONE` —— 事后 40 分钟复现，123 个文件逐字节不符 0 个，
 * 内容本来就对，只是当时边缘还没有。只读校验可以安全重试（发布 CLI 绝不重试）。
 * 最坏总等待 = 0+2+5+10+20 = 37 秒，加上 5 轮读回（约 2~4 秒/轮，6 并发）≈ 1 分钟内。
 */
const ASSET_VERIFY_DELAYS_MS = [0, 2000, 5000, 10000, 20000];
/** 失败诊断里最多列几个文件名（不要把上百个名字全倒进一行日志）。 */
const ASSET_VERIFY_MAX_NAMES = 5;
/** 诊断里 digest 只取前 12 位：足够区分内容不同，又不会把长串灌进日志。 */
const ASSET_DIGEST_PREFIX = 12;

function shortDigest(value) {
    return value == null ? '-' : String(value).slice(0, ASSET_DIGEST_PREFIX);
}

/**
 * 逐个读回 `/_astro/<name>` 并比对 sha256，带**有界重试 + 逐文件诊断**。
 *
 * 依赖全部可注入（manifest / request / log / sleep / delays），测试据此在离线环境里注入
 * 「第一轮缺文件、第二轮齐全」「始终缺同一个文件」「字节不同」三种 fetch，不必碰生产。
 *
 * 判定语义：
 *   - 只有**最后一轮**仍有失败才抛出，错误码保持 `LIVE_ASSET_BYTES_MISMATCH_<PLATFORM>`；
 *     消息里追加平台、失败文件名、HTTP 状态与两个 digest 的前 12 位（上次线上失败只给了一个码，
 *     复盘时被判为不可诊断）。
 *   - 每一轮失败都打一行 `{"phase":"verify-assets-retry", …}`，据此区分「边缘还没传播」（状态码
 *     多为 404、下一轮就通过）与「内容真的不一致」（状态码 200、digest 不同、每轮都一样）。
 *   - 成功那行保持原样：`{"phase":"verify-assets","platform":…,"files":N,"passed":true}`。
 */
export async function verifyAssets(platform, dependencies = {}) {
    const {
        manifest = read('assets.json'),
        request: requestImpl = request,
        log = console.log,
        sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
        delays = ASSET_VERIFY_DELAYS_MS
    } = dependencies;

    const code = 'LIVE_ASSET_BYTES_MISMATCH_' + platform.toUpperCase();
    let failures = [];

    for (let attempt = 0; attempt < delays.length; attempt += 1) {
        /* 第一次立即读回；之后按 delays 的节奏等待（0 也照样让出事件循环，别把「0 间隔」
           变成「同一个 tick 里连打同一张边缘」）。 */
        if (attempt > 0) await sleep(delays[attempt]);

        failures = [];
        await parallelFiles(manifest.files, async file => {
            let status = null;
            let liveDigest = null;
            let transport = null;
            try {
                const response = await requestImpl(platform, '/_astro/' + file.name);
                status = response.status;
                liveDigest = response.status === 200 ? digest(response.bytes) : null;
            } catch (error) {
                /* 单个文件的网络抖动不该让这一轮直接中止：记进失败清单，下一轮重试。 */
                transport = error instanceof Error && /^[A-Za-z]{1,32}$/.test(error.name) ? error.name.toUpperCase() : 'UNKNOWN';
            }
            if (status !== 200 || liveDigest !== file.sha256) {
                failures.push({ name: file.name, status, live: liveDigest, expected: file.sha256, transport });
            }
        });

        if (failures.length === 0) {
            log(JSON.stringify({ phase: 'verify-assets', platform, files: manifest.files.length, passed: true }));
            return;
        }

        const shown = failures.slice(0, ASSET_VERIFY_MAX_NAMES);
        log(JSON.stringify({
            phase: 'verify-assets-retry',
            platform,
            attempt: attempt + 1,
            maxAttempts: delays.length,
            failed: failures.length,
            digestMismatch: failures.filter(failure => failure.status === 200).length,
            names: shown.map(failure => failure.name),
            statuses: shown.map(failure => failure.status),
            nextRetryInMs: attempt < delays.length - 1 ? delays[attempt + 1] : null
        }));
    }

    const shown = failures.slice(0, ASSET_VERIFY_MAX_NAMES);
    const details = shown.map(failure => ({
        name: failure.name,
        status: failure.status,
        live: shortDigest(failure.live),
        expected: shortDigest(failure.expected),
        ...(failure.transport ? { transport: failure.transport } : {})
    }));
    throw new Error(
        `${code} platform=${platform} attempts=${delays.length} failed=${failures.length}` +
            `${failures.length > shown.length ? ` showing=${shown.length}` : ''} details=${JSON.stringify(details)}`
    );
}

/**
 * 真正的发布阶段。依赖全部可注入（默认走真实环境/网络），这样 tests/ 可以在不碰生产账号的
 * 前提下验证每个守卫的负例：环境、远端 main 复核、Cloudflare/EO 的 prepare 基线读回。
 */
export async function deploy(dependencies = {}) {
    const {
        environment = process.env,
        readMainSha = remoteMainSha,
        readState = read,
        cloudflare = cloudflareState,
        edgeone = edgeoneProject,
        edgeoneProduction = edgeoneProductionDeployment
    } = dependencies;
    assertProductionEnvironment(environment);
    /* 第一件实事：重做「main 是否已被更新」的判断。workflow 在拿到凭据之前已经用
       git ls-remote 跳过一次，但那段等待可能长达几分钟门禁；第二次判定保证「跳过了
       更新的 main」不会因为时间差而漏掉。查不到远端 SHA 也中止（失败即安全）。 */
    assertMainNotSuperseded(await readMainSha(), environment.GITHUB_SHA);
    const before = readState('before.json');
    assertUnchangedSincePrepare(await cloudflare(), before.cloudflare, 'PRODUCTION_CHANGED_SINCE_PREPARE');
    assertUnchangedSincePrepare(await edgeoneProduction(), before.edgeoneProductionDeployment, 'EDGEONE_PRODUCTION_CHANGED_SINCE_PREPARE');
    assertUnchangedSincePrepare((await edgeone()).ProjectId, before.edgeoneProjectId, 'EDGEONE_PROJECT_CHANGED_SINCE_PREPARE');
    const result = { sha: environment.GITHUB_SHA, release: before.cloudflare.release, phases: [] }; write('result.json', result);
    const record = (phase, fields = {}) => { lastPhase = phase; result.phases.push({ phase, ...fields }); write('result.json', result); };
    await coordinatedDeploy({
        async edgeoneCompatibility() { record('edgeone-compatibility', { deploymentId: await deployEdgeone(path.join(WORK, 'edgeone-compatibility/.edgeone'), 'edgeone-compatibility') }); },
        async verifyEdgeoneAssets() {
            await verifyAssets('edgeone');
            check(isDeepStrictEqual(await publicData('edgeone'), before.public), 'COMPATIBILITY_PUBLIC_API_CHANGED');
            check((await request('edgeone', '/')).status === 200, 'COMPATIBILITY_PAGE_UNAVAILABLE');
            record('edgeone-assets-and-runtime-verified');
        },
        async cloudflare() {
            console.log(JSON.stringify({ phase: 'cloudflare', status: 'publishing', worker: config.worker }));
            lastPhase = 'cloudflare';
            const output = runCli(path.join(ROOT, 'node_modules/wrangler/bin/wrangler.js'), ['deploy', '--config', path.join(WORK, 'wrangler.json'), '--keep-vars'], { CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID: config.accountId }, 'cloudflare');
            const version = output.match(/Current Version ID: ([a-f0-9-]+)/)?.[1]; check(version, 'CLOUDFLARE_VERSION_MISSING'); record('cloudflare', { version });
        },
        async verifyCloudflareAssets() { await verifyAssets('cloudflare'); record('cloudflare-assets-verified'); },
        async edgeoneFinal() {
            /* 兼容阶段自己就是一次 EO Production 发布，所以「与 prepare 基线相同」在这里必然
               不成立；能且必须成立的是：当前 Production 仍是本次兼容阶段刚发布的那个部署，
               即兼容发布与最终发布之间没有人从旁改过 EO 线上。prepare 的基线已在 deploy()
               开头比对过（EDGEONE_PRODUCTION_CHANGED_SINCE_PREPARE）。 */
            const compatibility = result.phases.find(x => x.phase === 'edgeone-compatibility');
            assertEdgeoneProductionUnchanged(compatibility?.deploymentId, await edgeoneProduction());
            record('edgeone-final', { deploymentId: await deployEdgeone(path.join(ROOT, 'dist-edgeone/.edgeone'), 'edgeone-final') });
        },
        async verifyFinal() {
            const state = await cloudflareState(), previous = before.cloudflare;
            check(isDeepStrictEqual({ ...state, version: previous.version }, previous), 'CLOUDFLARE_CONFIG_CHANGED');
            /* 记录值必须由真实比对推导：路由集合、SESSION 与 CLASS_MAP_DATA 绑定都比对过，
               secrets 的**取值**没有任何读回接口，所以这里不再声称「secrets 未变」——
               `--keep-vars` 会保留线上既有 secrets，那属于 CLI 行为，不是本字段的证据。 */
            const bindingsAndRoutesUnchanged = isDeepStrictEqual(
                { routes: state.routes, sessionNamespace: state.sessionNamespace, dataNamespace: state.dataNamespace },
                { routes: previous.routes, sessionNamespace: previous.sessionNamespace, dataNamespace: previous.dataNamespace });
            check(bindingsAndRoutesUnchanged, 'CLOUDFLARE_BINDINGS_OR_ROUTES_CHANGED');
            for (const platform of ['cloudflare', 'edgeone']) {
                check(isDeepStrictEqual(await publicData(platform), before.public), 'FINAL_PUBLIC_DATA_CHANGED');
                const manifest = await request(platform, '/deployment-assets.json');
                check(manifest.status === 200 && isDeepStrictEqual(JSON.parse(manifest.bytes), read('assets.json')), 'FINAL_ASSET_MANIFEST_MISMATCH');
                if (platform === 'edgeone') {
                    const expected = expectedEdgeonePage();
                    const old = fs.readFileSync(path.join(WORK, 'previous-index.html'));
                    const page = await readEdgeoneResource(() => request(platform, '/'), old.equals(expected) ? undefined : old);
                    assertEdgeonePage(page, expected);
                } else {
                    check((await request(platform, '/')).status === 200, 'FINAL_PAGE_UNAVAILABLE');
                }
            }
            await verifyAssets('edgeone'); record('final-runtime-verified', { stats: before.public.data.stats, preservedRoutes: state.routes.length, bindingsAndRoutesUnchanged });
        }
    });
    result.success = true; write('result.json', result);
    if (environment.GITHUB_STEP_SUMMARY) fs.appendFileSync(environment.GITHUB_STEP_SUMMARY, `## Dual production deployment\n\n- Commit: ${result.sha}\n- Release: ${result.release}\n- CF and EO production verified; previous chunks retained.\n- Data, KV bindings, routes and DNS preserved; existing Worker secrets are left in place by --keep-vars (values are never read back or compared).\n- Public chunks per platform: ${read('assets.json').files.length}\n`);
}

/**
 * 把顶层 catch 到的错误分成「分类码 + 结构化诊断 + cause」。
 *
 * 契约：分类码是消息的**第一个字段**（`<CODE>` 或 `<CODE> key=value …`），`<CODE>` 必须匹配
 * `^[A-Z0-9_]+$`。这样资产读回失败可以把 `platform=… failed=… details=[…]` 附在码后面，
 * 而日志里的 `error` 字段仍然是 `LIVE_ASSET_BYTES_MISMATCH_<PLATFORM>`（外部契约不变）。
 *
 * 安全边界：只有「第一个字段是严格码」的才透出 detail。未分类的错误（TypeError、网络异常等）
 * 一律降级成 `PRODUCTION_DEPLOY_FAILED` 且**不打印 message** —— 它可能带 URL、服务器响应片段
 * 或凭据，只暴露 error.name 的类别。
 */
export function classifyFailure(error) {
    const message = typeof error?.message === 'string' ? error.message : '';
    const [firstToken, ...rest] = message.split(' ');
    const classified = /^[A-Z0-9_]+$/.test(firstToken || '');
    return {
        classified,
        code: classified ? firstToken : 'PRODUCTION_DEPLOY_FAILED',
        detail: classified ? rest.join(' ') : '',
        cause: error instanceof Error && /^[A-Za-z]{1,32}$/.test(error.name) ? error.name.toUpperCase() : 'UNKNOWN'
    };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const commands = { diagnose: diagnoseTransport, prepare, 'stage-compatibility': stageCompatibility, 'verify-preview': verifyPreview, deploy };
    Promise.resolve().then(() => { check(process.argv.length === 3 && Object.hasOwn(commands, process.argv[2]), 'INVALID_PRODUCTION_COMMAND'); return commands[process.argv[2]](); }).catch(error => {
        const { classified, code, detail, cause } = classifyFailure(error);
        console.error(JSON.stringify({ error: code, phase: lastPhase || null, ...(detail ? { detail } : {}), ...(classified ? {} : { cause }) }));
        try {
            const file = path.join(WORK, 'result.json');
            if (fs.existsSync(file)) {
                const current = JSON.parse(fs.readFileSync(file, 'utf8'));
                current.failure = { code, cause, phase: lastPhase || null, ...(detail ? { detail } : {}) };
                fs.writeFileSync(file, JSON.stringify(current, null, 2) + '\n');
            }
        } catch (_ignored) { /* 证据写入失败不能掩盖原始失败 */ }
        process.exitCode = 1;
    });
}
